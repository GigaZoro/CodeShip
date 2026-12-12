import { RegistryProvider } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type RuntimeMode,
} from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { useState, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { ComposerControlsBar } from "./ComposerControlsBar";
import { findUnlabeledUsageControls, resolveUsageTarget } from "~/uiFeedback/usageTarget";
import { markOpenToPermissions } from "./composerEventScope";
import { resolveRuntimeModeOption, runtimeModeOptions } from "./runtimeModeConfig";

const environmentId = EnvironmentId.make("auto-composer");
const instanceId = ProviderInstanceId.make("claude");
const codexInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("claudeAgent");
const models = ["sonnet", "opus"].map((model) => ({
  slug: model,
  name: `Claude ${model}`,
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High", isDefault: true },
          { id: "xhigh", label: "Extra High" },
        ],
      },
    ],
  },
}));
const entries = deriveProviderInstanceEntries([
  {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models,
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: codexInstanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [
      {
        slug: "gpt-test",
        name: "GPT Test",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "ultra", label: "Ultra" },
              ],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  },
]);
const saved: ModelSelection = {
  instanceId,
  model: "sonnet",
  options: [{ id: "effort", value: "medium" }],
};
const startedAuto: ModelSelection = { ...saved, quotaAwareAuto: true };
function Controls({
  quotaAware = true,
  ...overrides
}: Partial<ComponentProps<typeof ComposerControlsBar>> & { quotaAware?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <RegistryProvider
      initialValues={[
        [
          serverEnvironment.configValueAtom(environmentId),
          {
            environment: { capabilities: quotaAware ? { quotaAwareAuto: true } : {} },
            settings: DEFAULT_SERVER_SETTINGS,
          },
        ],
      ]}
    >
      <ComposerControlsBar
        environmentId={environmentId}
        workspaceCwd={null}
        routeKind="server"
        routeThreadRef={{ environmentId, threadId: ThreadId.make("auto-thread") }}
        draftId={null}
        selectedProvider={driver}
        selectedInstanceId={instanceId}
        selectedModel={saved.model}
        selectedProviderModels={models}
        composerModelOptions={{ [instanceId]: saved.options }}
        reportedModelSelection={saved}
        promptUltrathink="none"
        onPromptEdit={() => {}}
        effortDisplay="label"
        compatibleRuntimeMode="auto"
        defaultRuntimeMode="auto"
        compatibleRuntimeModeOptions={[]}
        handleRuntimeModeChange={() => {}}
        composerControlsCollapsed={false}
        showProviderUnavailable={false}
        providerSetupInstanceId={undefined}
        providerUnavailableLabel=""
        onOpenProviderSetup={() => {}}
        providerCatalogPending={false}
        isSendBusy={false}
        multipleModelsEnabled={false}
        multipleModelSelections={null}
        onMultipleModelSelectionsChange={() => {}}
        selectedModelSelection={saved}
        supportsAuto={quotaAware}
        autoPick={null}
        autoChosen={null}
        onProviderModelSelect={() => {}}
        activeThreadModelSelection={saved}
        selectedModelForPickerWithCustomFallback={saved.model}
        lockedProvider={driver}
        lockedContinuationGroupKey={null}
        providerInstanceEntries={entries}
        keybindings={compileResolvedKeybindingsConfig([])}
        modelOptionsByInstance={
          new Map(
            entries.map((entry) => [
              entry.instanceId,
              entry.models.map(({ slug, name, isCustom }) => ({ slug, name, isCustom })),
            ]),
          )
        }
        terminalOpen={false}
        modelPickerOpen={open}
        onModelPickerOpenChange={setOpen}
        modelPickerIconClassName={undefined}
        getModelDisabledReason={() => null}
        {...overrides}
      />
    </RegistryProvider>
  );
}

it("keeps credit use on the Auto button and the route in its menu", async () => {
  const description = "Auto selected Claude · opus · Uses authorized credits";
  await using screen = await render(
    <Controls
      selectedModelSelection={startedAuto}
      autoChosen={{ instanceId, model: "opus", description, onCredits: true }}
    />,
  );
  const trigger = screen.getByRole("button", { name: /Auto, Claude opus/ });
  expect(trigger.element().textContent).toBe("Auto · opus · Credits");
  expect(trigger.element().getAttribute("aria-label")).toContain("Credits");
  await trigger.click();
  await expect.element(page.getByText(description)).toBeVisible();
});

it("names the model a started Auto chat runs, without effort, and only where Auto runs", async () => {
  await using screen = await render(
    <Controls selectedModelSelection={startedAuto} autoChosen={{ instanceId, model: "opus" }} />,
  );
  const trigger = screen.getByRole("button", {
    name: "Auto, Claude opus, Permissions: Auto",
    exact: true,
  });
  await expect.element(trigger).toHaveTextContent("Auto · opus");
  expect(trigger.element().textContent).toBe("Auto · opus");
  await trigger.click();
  await expect.element(page.getByRole("option", { name: /Auto Claude opus/ })).toBeVisible();
  await expect
    .element(
      page.getByText(
        "Auto chooses a provider when work starts, using available allowance and reset times.",
      ),
    )
    .toBeVisible();

  // Before Auto's first choice the trigger names only Auto.
  await screen.rerender(<Controls selectedModelSelection={startedAuto} />);
  const unchosen = screen.getByRole("button", { name: "Auto, Permissions: Auto", exact: true });
  await expect.element(unchosen).toBeVisible();
  expect(unchosen.element().textContent).toBe("Auto");

  // A server too old for Auto shows the chat's model.
  await screen.rerender(
    <Controls
      key="old-server"
      quotaAware={false}
      selectedModelSelection={startedAuto}
      autoChosen={{ instanceId, model: "opus" }}
    />,
  );
  await expect
    .element(
      screen.getByRole("button", { name: "Claude sonnet, Medium, Permissions: Auto", exact: true }),
    )
    .toHaveTextContent("sonnetMedium");

  await screen.rerender(<Controls key="pinned" />);
  const pinned = screen.getByRole("button", {
    name: "Claude sonnet, Medium, Permissions: Auto",
    exact: true,
  });
  await expect.element(pinned).toHaveTextContent("sonnetMedium");
  await pinned.click();
  await expect
    .element(page.getByRole("radio", { name: "Medium" }))
    .toHaveAttribute("aria-checked", "true");

  const placeholder = {
    instanceId: ProviderInstanceId.make("missing"),
    model: "not-loaded",
    quotaAwareAuto: true,
  };
  await screen.rerender(
    <Controls
      key="fresh-auto"
      providerCatalogPending
      selectedModelSelection={placeholder}
      autoPick={placeholder}
      selectedModel={placeholder.model}
      providerInstanceEntries={[]}
      selectedProviderModels={[]}
      modelOptionsByInstance={new Map()}
      lockedProvider={null}
    />,
  );
  const destination = screen.getByRole("button", { name: "Auto, Permissions: Auto", exact: true });
  await expect.element(destination).toBeEnabled();
  await destination.click();
  await expect
    .element(page.getByRole("option", { name: /Auto Choose a provider automatically/ }))
    .toBeVisible();
});

it("offers Auto as the first Favorites row instead of a tab of its own", async () => {
  const onProviderModelSelect = vi.fn();
  await using screen = await render(
    <Controls
      selectedModelSelection={saved}
      autoPick={startedAuto}
      onProviderModelSelect={onProviderModelSelect}
    />,
  );
  await screen.getByRole("button", { name: /Claude sonnet/ }).click();
  const rail = page.getByRole("toolbar", { name: "Providers" });
  await expect.element(rail.getByRole("button", { name: "Favorites" })).toBeVisible();
  await expect
    .element(rail.getByRole("button", { name: "Auto", exact: true }))
    .not.toBeInTheDocument();

  await rail.getByRole("button", { name: "Favorites" }).click();
  const options = page.getByRole("option");
  await expect
    .element(options.first())
    .toHaveAccessibleName(/^Auto Choose a provider automatically/);
  await expect.element(page.getByText("No favorites yet")).toBeVisible();

  await page.getByRole("combobox").fill("au");
  await expect.element(options.first()).toHaveAccessibleName(/^Auto /);

  await options.first().click();
  expect(onProviderModelSelect).toHaveBeenCalledWith(
    startedAuto.instanceId,
    startedAuto.model,
    expect.anything(),
  );
});

const permissionOptions = runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode));

function RunChip(props: {
  initialMode: RuntimeMode;
  defaultRuntimeMode: RuntimeMode;
  options?: typeof permissionOptions;
}) {
  const [mode, setMode] = useState<RuntimeMode>(props.initialMode);
  return (
    <div data-slot="composer-shell">
      <Controls
        compatibleRuntimeMode={mode}
        defaultRuntimeMode={props.defaultRuntimeMode}
        compatibleRuntimeModeOptions={props.options ?? permissionOptions}
        handleRuntimeModeChange={setMode}
      />
      <p role="status" aria-label="Current mode">
        {mode}
      </p>
    </div>
  );
}

it("names only a non-default mode in the run chip and changes it from the same popover", async () => {
  await using screen = await render(
    <RunChip initialMode="approval-required" defaultRuntimeMode="approval-required" />,
  );
  const chip = screen.getByRole("button", { name: /Claude sonnet/ });
  await expect.element(chip).toHaveAccessibleName(/Permissions: Supervised$/);
  await expect.element(chip.getByText("Supervised")).not.toBeInTheDocument();

  await chip.click();
  await page.getByRole("radio", { name: "Auto-accept edits" }).click();
  await expect
    .element(screen.getByRole("status", { name: "Current mode" }))
    .toHaveTextContent("auto-accept-edits");
  await expect.element(chip.getByText("Auto-accept edits")).toBeVisible();
});

it.each([
  { collapsed: false, width: 154 },
  { collapsed: true, width: 154 },
  { collapsed: false, width: 124 },
])(
  "keeps the model, effort and full access readable at $width px (collapsed: $collapsed)",
  async ({ collapsed, width }) => {
    await using screen = await render(
      <div className="flex" style={{ width }} data-slot="composer-shell">
        <Controls
          compatibleRuntimeMode="full-access"
          defaultRuntimeMode="full-access"
          composerControlsCollapsed={collapsed}
          compatibleRuntimeModeOptions={permissionOptions}
        />
      </div>,
    );
    const chip = screen.getByRole("button", { name: /Claude sonnet/ });
    for (const text of ["Full access", "sonnet", "Medium"]) {
      const label = chip.getByText(text, { exact: true });
      await expect.element(label).toBeVisible();
      const element = label.element();
      expect(element.scrollWidth, text).toBeLessThanOrEqual(element.clientWidth);
      if (text === "sonnet" || text === "Medium") {
        const word = document.createRange();
        word.selectNodeContents(element);
        expect(word.getClientRects(), text).toHaveLength(1);
      }
      const bounds = element.getBoundingClientRect();
      const trigger = chip.element().getBoundingClientRect();
      expect(bounds.top).toBeGreaterThanOrEqual(trigger.top);
      expect(bounds.bottom).toBeLessThanOrEqual(trigger.bottom);
      expect(bounds.left).toBeGreaterThanOrEqual(trigger.left);
      expect(bounds.right).toBeLessThanOrEqual(trigger.right);
      expect(trigger.width).toBeLessThanOrEqual(width);
    }
    await chip.click();
    await expect.element(page.getByRole("radio", { name: "Full access" })).toBeVisible();
  },
);

it("opens on the checked permission when composer.mode marked the run chip", async () => {
  await using screen = await render(
    <RunChip initialMode="auto-accept-edits" defaultRuntimeMode="approval-required" />,
  );
  const chip = screen.getByRole("button", { name: /Claude sonnet/ });
  markOpenToPermissions(chip.element() as HTMLElement);
  await chip.click();
  await expect.element(page.getByRole("radio", { name: "Auto-accept edits" })).toHaveFocus();

  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(screen.getByRole("status", { name: "Current mode" }))
    .toHaveTextContent("auto");
  await expect.element(page.getByRole("radio", { name: "Auto", exact: true })).toHaveFocus();
});

it("keeps a mode blocked by policy reachable to read why, and arrows past it", async () => {
  const blockedReason = "Your organization manages this";
  const options = permissionOptions.map((option) =>
    option.mode === "full-access" ? { ...option, disabledReason: blockedReason } : option,
  );
  await using screen = await render(
    <RunChip initialMode="full-access" defaultRuntimeMode="auto" options={options} />,
  );
  const chip = screen.getByRole("button", { name: /Claude sonnet/ });
  markOpenToPermissions(chip.element() as HTMLElement);
  await chip.click();
  const fullAccess = page.getByRole("radio", { name: "Full access" });
  await expect.element(fullAccess).toHaveFocus();
  await expect.element(fullAccess).toHaveAccessibleDescription(blockedReason);

  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(screen.getByRole("status", { name: "Current mode" }))
    .toHaveTextContent("approval-required");
  await userEvent.keyboard("{ArrowLeft}");
  await expect
    .element(screen.getByRole("status", { name: "Current mode" }))
    .toHaveTextContent("auto");
});

it("counts the run chip and each choice in its picker under their own usage ids", async () => {
  await using screen = await render(
    <RunChip initialMode="approval-required" defaultRuntimeMode="approval-required" />,
  );
  const chip = screen.getByRole("button", { name: /Claude sonnet/ });
  expect(resolveUsageTarget(chip.element())).toBe("composer:run");

  await chip.click();
  await expect.element(page.getByRole("radio", { name: "Auto-accept edits" })).toBeVisible();
  expect(findUnlabeledUsageControls()).toEqual([]);
  expect(resolveUsageTarget(page.getByRole("option", { name: /Claude opus/ }).element())).toBe(
    "composer:run.model",
  );
  expect(resolveUsageTarget(page.getByRole("radio", { name: /^High/ }).element())).toBe(
    "composer:run.effort",
  );
  expect(resolveUsageTarget(page.getByRole("radio", { name: "Auto-accept edits" }).element())).toBe(
    "composer:run.mode",
  );
});
