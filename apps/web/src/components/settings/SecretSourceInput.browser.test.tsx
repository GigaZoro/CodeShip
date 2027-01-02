import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  SecretProviderId,
  SecretProviderKind,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { configuredSecretSources } from "@t3tools/client-runtime/secret-request";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, type Screen } from "../../../test/render";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const personal = SecretProviderId.make("personal");
const work = SecretProviderId.make("work");
const onePassword = (label: string, config: unknown) => ({
  kind: SecretProviderKind.make("one_password"),
  label,
  config,
});
const sources = configuredSecretSources({
  [personal]: onePassword("Personal", { account: "personal" }),
  [work]: onePassword("Work", { account: "work" }),
});

vi.mock(import("../../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  const older = Atom.make({ secretReferences: true });
  const local = Atom.make({
    secretReferences: true,
    onePasswordLocalServiceAccount: true,
  });
  const reader = Atom.make({
    secretReferences: true,
    onePasswordLocalServiceAccount: true,
    onePasswordVaultReader: "v".repeat(26),
  });
  const unsupported = Atom.make({
    secretReferences: true,
    onePasswordServiceAccount: false,
  });
  const supported = Atom.make({
    secretReferences: true,
    onePasswordServiceAccount: true,
  });
  return {
    serverEnvironment: {
      configValueAtom: (environmentId: EnvironmentId) =>
        ({
          "remote-local": local,
          "remote-reader": reader,
          "remote-supported": supported,
          "remote-unsupported": unsupported,
        })[environmentId as string] ?? older,
    } as never,
  };
});

vi.mock(import("../../hooks/useSettings"), () => ({
  useEnvironmentSettings: ((_: EnvironmentId, select: (settings: UnifiedSettings) => unknown) =>
    select({
      ...DEFAULT_UNIFIED_SETTINGS,
      secretProviders: {
        [personal]: onePassword("Personal", { account: "personal" }),
        [SecretProviderId.make("machine")]: onePassword("Machine", { auth: "service-account" }),
        [work]: onePassword("Work", { auth: "linux-service-account" }),
        [SecretProviderId.make("reader")]: onePassword("Agents", {
          auth: "vault-reader",
          vault: "v".repeat(26),
        }),
      },
    })) as never,
}));

function ConfiguredSecretSourceInput({
  environmentId,
  ...props
}: Pick<ComponentProps<typeof SecretSourceInput>, "value" | "onSecretChange"> & {
  environmentId: EnvironmentId;
}) {
  const sources = useSecretSources(environmentId);
  return (
    <SecretSourceInput aria-label="API key" sources={sources} onCommit={() => {}} {...props} />
  );
}

const reference = (screen: Screen) => screen.getByRole("textbox", { name: "API key reference" });

async function commitReference(screen: Screen, value: string) {
  await userEvent.clear(reference(screen));
  await userEvent.type(reference(screen), value);
  await userEvent.keyboard("{Enter}");
}

describe("SecretSourceInput", () => {
  it.each(["readOnly", "disabled"] as const)("locks every part while %s", async (lock) => {
    const onSecretChange = vi.fn();
    const props = {
      "aria-label": "API key",
      value: { provider: personal, reference: "op://Private/OpenAI/credential" },
      sources,
      onCommit: () => {},
      onSecretChange,
    };
    await using screen = await render(<SecretSourceInput {...props} />);
    await userEvent.click(reference(screen));
    await screen.rerender(<SecretSourceInput {...props} {...{ [lock]: true }} />);

    const source = screen.getByRole("combobox", { name: "API key source" });
    if (lock === "disabled") {
      await expect.element(reference(screen)).toBeDisabled();
      await expect.element(source).toBeDisabled();
      return;
    }
    await expect.element(reference(screen)).toHaveFocus();
    await userEvent.keyboard("changed{Enter}");
    await expect.element(reference(screen)).toHaveValue("op://Private/OpenAI/credential");
    await userEvent.click(source);
    await userEvent.click(page.getByRole("option", { name: "Value" }));
    await userEvent.keyboard("{Escape}");
    await expect.element(source).toHaveAttribute("title", "Personal");
    expect(onSecretChange).not.toHaveBeenCalled();
  });

  it("moves a reference to another provider only once one is committed for it", async () => {
    const onSecretChange = vi.fn();
    const onValidityChange = vi.fn();
    await using screen = await render(
      <SecretSourceInput
        aria-label="API key"
        value={{ provider: personal, reference: "op://Private/OpenAI/credential" }}
        sources={sources}
        onCommit={() => {}}
        onSecretChange={onSecretChange}
        onValidityChange={onValidityChange}
      />,
    );

    await userEvent.click(screen.getByRole("combobox", { name: "API key source" }));
    await userEvent.click(page.getByRole("option", { name: "Work" }));
    expect(onSecretChange).not.toHaveBeenCalled();
    expect(onValidityChange).toHaveBeenLastCalledWith(false);
    await expect.element(reference(screen)).toHaveValue("");

    await commitReference(screen, "op://Shared/OpenAI test/credential");
    expect(onSecretChange).toHaveBeenCalledExactlyOnceWith({
      provider: work,
      reference: "op://Shared/OpenAI test/credential",
    });
    expect(onValidityChange).toHaveBeenLastCalledWith(true);
  });

  it("removes an existing service account reference on an unsupported host", async () => {
    const onSecretChange = vi.fn();
    await using screen = await render(
      <ConfiguredSecretSourceInput
        environmentId={EnvironmentId.make("remote-unsupported")}
        value={{ provider: work, reference: "op://Private/OpenAI/credential" }}
        onSecretChange={onSecretChange}
      />,
    );

    await expect.element(reference(screen)).toHaveValue("op://Private/OpenAI/credential");
    await userEvent.clear(reference(screen));
    await userEvent.keyboard("{Enter}");
    expect(onSecretChange).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it.each([
    ["remote-older", ["Personal"]],
    ["remote-unsupported", ["Personal"]],
    ["remote-supported", ["Personal", "Work"]],
    ["remote-local", ["Personal", "Machine"]],
    ["remote-reader", ["Personal", "Machine", "Agents"]],
  ] as const)("offers only the sources %s can read for new mappings: %s", async (host, offered) => {
    await using screen = await render(
      <ConfiguredSecretSourceInput
        environmentId={EnvironmentId.make(host)}
        value=""
        onSecretChange={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("combobox", { name: "API key source" }));

    await expect
      .poll(() =>
        page
          .getByRole("option")
          .elements()
          .map((option) => option.textContent),
      )
      .toEqual(["Value", ...offered]);
  });

  it("rejects a reference 1Password cannot read", async () => {
    const onSecretChange = vi.fn();
    const onValidityChange = vi.fn();
    await using screen = await render(
      <SecretSourceInput
        aria-label="API key"
        value={{ provider: personal, reference: "op://Private/OpenAI/credential" }}
        sources={sources}
        onCommit={() => {}}
        onSecretChange={onSecretChange}
        onValidityChange={onValidityChange}
      />,
    );

    await commitReference(screen, "Private/OpenAI/credential");
    expect(onSecretChange).not.toHaveBeenCalled();
    expect(onValidityChange).toHaveBeenLastCalledWith(false);
    await expect.element(reference(screen)).toHaveAttribute("aria-invalid", "true");
    await expect.element(reference(screen)).toHaveValue("Private/OpenAI/credential");
    await commitReference(screen, "op://Private/OpenAI/replacement");
    expect(onValidityChange).toHaveBeenLastCalledWith(true);
    expect(onSecretChange).toHaveBeenCalledExactlyOnceWith({
      provider: personal,
      reference: "op://Private/OpenAI/replacement",
    });
  });

  it.each(["op://Private/OpenAI/API key", "op://Private/OpenAI/credential?attribute=otp"])(
    "requires a CLI-safe reference for a Linux service account when given %s",
    async (unsupportedReference) => {
      const onSecretChange = vi.fn();
      await using screen = await render(
        <SecretSourceInput
          aria-label="API key"
          value={{ provider: personal, reference: "op://Private/OpenAI/credential" }}
          sources={configuredSecretSources({
            [personal]: onePassword("Personal", { auth: "linux-service-account" }),
          })}
          onCommit={() => {}}
          onSecretChange={onSecretChange}
        />,
      );

      await commitReference(screen, unsupportedReference);

      expect(onSecretChange).not.toHaveBeenCalled();
      await expect.element(reference(screen)).toHaveAccessibleDescription(/Use IDs/);
    },
  );
});
