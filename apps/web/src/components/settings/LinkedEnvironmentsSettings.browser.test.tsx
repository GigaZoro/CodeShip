import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { connectPairing, reachesEnvironment } from "~/connection/onboarding";
import { removeLocalStorageItem } from "~/hooks/useLocalStorage";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { axeViolations } from "../../../test/axe";
import { render } from "../../../test/render";
import { SidebarMachineStrip } from "../sidebar/SidebarMachineStrip";
import { SidebarProvider } from "../ui/sidebar";
import { LinkedEnvironmentsSettings } from "./LinkedEnvironmentsSettings";

const hostId = EnvironmentId.make("mac");
const pairingHostId = EnvironmentId.make("desk");
const vmLink: PeerLinkSummary = {
  environmentId: EnvironmentId.make("vm"),
  label: "boat-task",
  urls: ["http://127.0.0.1:3773"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe(0),
  expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
};

// What the host's `peerLinks.list` answers. The CLI and agents link machines without this client.
const server = vi.hoisted(() => ({
  links: [] as Array<PeerLinkSummary>,
  started: 0,
  interrupted: 0,
  answer: Promise.resolve(),
}));

function setup() {
  server.links = [];
  server.started = 0;
  server.interrupted = 0;
  server.answer = Promise.resolve();
}

const savedAtom = Atom.make(false).pipe(Atom.keepAlive);

vi.mock(import("../sidebar/useSidebarMachines"), () => ({
  useSidebarMachines: () => {
    const saved = useAtomValue(savedAtom);
    return [{ environmentId: pairingHostId, label: "Desk" }, ...(saved ? [vmLink] : [])].map(
      ({ environmentId, label }) => ({
        environmentId,
        label,
        name: label,
        machineKind: "server" as const,
        disconnected: false,
        availability: "live" as const,
        enabled: true,
        lastSeenAt: null,
      }),
    );
  },
}));

vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom: AtomModule } = await import("effect/reactivity");
  const EffectModule = await import("effect/Effect");
  // The real list query's options: stale-while-revalidate, revalidating only when it is built.
  const list = AtomModule.make(
    EffectModule.gen(function* () {
      server.started += 1;
      yield* EffectModule.promise(() => server.answer);
      return { links: [...server.links] };
    }).pipe(
      EffectModule.onInterrupt(() =>
        EffectModule.sync(() => {
          server.interrupted += 1;
        }),
      ),
    ),
  ).pipe(AtomModule.swr({ staleTime: 10_000, revalidateOnMount: true }));
  const denied = AtomModule.make(false);
  const lists = AtomModule.make((get) => [get(list)]);
  return {
    ...actual,
    usePeerLinkHosts: () => [{ environmentId: pairingHostId, label: "Desk" }] as never,
    peerLinkListsAtom: () => lists,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      list: (() => list) as never,
      link: { ...actual.peerLinkEnvironment.link, permissionAtom: () => denied },
      unlink: { ...actual.peerLinkEnvironment.unlink, permissionAtom: () => denied },
    },
  };
});

function pairing(allowed = true) {
  setup();
  server.links = [vmLink];
  const registry = AtomRegistry.make();
  const permission = Atom.make(allowed);
  const gate = vi
    .spyOn(peerLinkEnvironment.pairClient, "permissionAtom")
    .mockReturnValue(permission);
  const request = vi
    .spyOn(peerLinkEnvironment.pairClient, "run")
    .mockReturnValue(Effect.succeed({ ...vmLink, type: "credential", credential: "" }));
  const probe = vi.spyOn(reachesEnvironment, "run").mockReturnValue(Effect.succeed(true));
  const save = vi.spyOn(connectPairing, "run").mockImplementation(() => {
    registry.set(savedAtom, true);
    return Effect.succeed(vmLink.environmentId);
  });
  return {
    get saved() {
      return registry.get(savedAtom);
    },
    request,
    probe,
    save,
    settings: (
      <RegistryContext value={registry}>
        <LinkedEnvironmentsSettings
          environmentId={pairingHostId}
          environmentLabel={null}
          isSearchTarget={false}
        />
      </RegistryContext>
    ),
    strip: (
      <RegistryContext value={registry}>
        <SidebarProvider>
          <SidebarMachineStrip />
        </SidebarProvider>
      </RegistryContext>
    ),
    [Symbol.dispose]() {
      save.mockRestore();
      probe.mockRestore();
      request.mockRestore();
      gate.mockRestore();
      registry.dispose();
    },
  };
}

/** Stands in for the chat composer, which reads the same list while a thread is open. */
function ComposerReader() {
  const result = useAtomValue(peerLinkEnvironment.list({ environmentId: hostId, input: {} }));
  return AsyncResult.isSuccess(result) ? <p>Composer loaded</p> : null;
}

describe("LinkedEnvironmentsSettings", () => {
  it("adds a full-access machine from Settings on the first click without asking for a code", async () => {
    using flow = pairing();
    await using screen = await render(flow.settings);
    const add = screen.getByRole("button", { name: "Add to this app" });
    await expect.element(add).toBeVisible();
    expect(flow.request).not.toHaveBeenCalled();

    await add.click();

    await expect.poll(() => flow.saved).toBe(true);
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(flow.request.mock.calls.map(([, input]) => input)).toEqual([
      { environmentId: pairingHostId, input: { environmentId: vmLink.environmentId } },
    ]);
    expect(flow.save.mock.calls.map(([, input]) => input.expectedEnvironmentId)).toEqual([
      vmLink.environmentId,
    ]);
  });

  it.each([
    "auto",
    "expired",
    "no permission",
    "refused",
    "unsupported",
    "unreachable",
    "pairing failed",
  ])("keeps the address and asks for manual pairing when %s", async (reason) => {
    using flow = pairing(reason !== "no permission");
    if (reason === "auto") server.links = [{ ...vmLink, access: "auto" }];
    if (reason === "expired") server.links = [{ ...vmLink, expiresAt: DateTime.makeUnsafe(0) }];
    if (reason === "refused") flow.request.mockReturnValue(Effect.die("refused"));
    if (reason === "unsupported") {
      flow.request.mockReturnValue(
        Effect.succeed({ ...vmLink, type: "unsupported", reason: "version" }),
      );
    }
    if (reason === "unreachable") flow.probe.mockReturnValue(Effect.succeed(false));
    if (reason === "pairing failed") flow.save.mockReturnValue(Effect.die("refused"));
    await using screen = await render(flow.settings);

    await screen.getByRole("button", { name: "Add to this app" }).click();

    const dialog = page.getByRole("dialog", { name: "Add boat-task to this app" });
    await expect
      .element(dialog.getByRole("textbox", { name: "Address" }))
      .toHaveValue(vmLink.urls[0]!);
    await expect.element(dialog.getByRole("textbox", { name: "Pairing code" })).toHaveValue("");
    expect(flow.saved).toBe(false);
    expect(flow.request).toHaveBeenCalledTimes(
      ["auto", "expired", "no permission"].includes(reason) ? 0 : 1,
    );
    expect(flow.save).toHaveBeenCalledTimes(reason === "pairing failed" ? 1 : 0);
  });

  it("returns keyboard focus to the sidebar suggestion after canceling manual pairing", async () => {
    using flow = pairing(false);
    await using screen = await render(flow.strip);
    await screen.getByRole("button", { name: /^Machines:/ }).click();
    const list = page.getByRole("dialog", { name: "Machines" });
    const add = list.getByRole("button", { name: "Add to this app" });
    await expect.element(add).toHaveAccessibleDescription(vmLink.label);
    (add.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const dialog = page.getByRole("dialog", { name: "Add boat-task to this app" });
    await expect.element(dialog.getByRole("textbox", { name: "Pairing code" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(add).toHaveFocus();
    expect(flow.request).not.toHaveBeenCalled();
  });

  it("keeps the sidebar action in place while checking an unreachable address", async () => {
    using flow = pairing();
    const probe = Promise.withResolvers<boolean>();
    flow.probe.mockReturnValue(Effect.promise(() => probe.promise));
    await using screen = await render(flow.strip);
    await screen.getByRole("button", { name: /^Machines:/ }).click();
    const list = page.getByRole("dialog", { name: "Machines" });
    const add = list.getByRole("button", { name: "Add to this app" });
    await expect.element(add).toBeVisible();
    const width = (add.element() as HTMLElement).offsetWidth;
    await add.click();

    const adding = list.getByRole("button", { name: "Adding…" });
    await expect.element(adding).toBeDisabled();
    expect((adding.element() as HTMLElement).offsetWidth).toBe(width);
    probe.resolve(false);

    const dialog = page.getByRole("dialog", { name: "Add boat-task to this app" });
    await expect
      .element(dialog.getByRole("textbox", { name: "Address" }))
      .toHaveValue(vmLink.urls[0]!);
    expect(flow.save).not.toHaveBeenCalled();
  });

  it("remembers a dismissal after reopening the list but still allows adding in Settings", async () => {
    using flow = pairing();
    using _dismissal = {
      [Symbol.dispose]: () => removeLocalStorageItem("t3code:sidebar:dismissed-linked-machines"),
    };
    await using screen = await render(flow.strip);
    const trigger = screen.getByRole("button", { name: /^Machines:/ });
    await trigger.click();
    const list = page.getByRole("dialog", { name: "Machines" });
    await list.getByRole("button", { name: "Dismiss boat-task on this device" }).click();
    await expect.element(list.getByText(vmLink.label)).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(list).not.toBeInTheDocument();
    await trigger.click();
    await expect.element(list).toBeVisible();
    await expect.element(list.getByText(vmLink.label)).not.toBeInTheDocument();
    await screen.rerender(flow.settings);
    await expect.element(screen.getByRole("button", { name: "Add to this app" })).toBeVisible();
    expect(flow.request).not.toHaveBeenCalled();
  });

  it("offers a missing linked machine in the single-machine footer and replaces it on connection", async () => {
    using flow = pairing();
    await using screen = await render(flow.strip);
    const trigger = screen.getByRole("button", { name: /^Machines:/ });
    await expect.element(trigger).toBeVisible();
    expect(server.started).toBe(0);
    await trigger.click();
    const list = page.getByRole("dialog", { name: "Machines" });
    await expect.element(list.getByText(vmLink.label, { exact: true })).toBeVisible();
    expect(flow.request).not.toHaveBeenCalled();
    expect(await axeViolations(list.element())).toEqual([]);

    await list.getByRole("button", { name: "Add to this app" }).click();
    await expect.poll(() => flow.saved).toBe(true);

    await expect.element(trigger).toHaveAccessibleName(/boat-task Connected/i);
    await expect
      .element(list.getByRole("button", { name: "Add to this app" }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
  });

  it("shows a link made elsewhere while the composer keeps the list loaded", async () => {
    setup();
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using composer = await render(
      <RegistryContext.Provider value={registry}>
        <ComposerReader />
      </RegistryContext.Provider>,
    );
    await expect.element(composer.getByText("Composer loaded")).toBeVisible();

    server.links = [vmLink];
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <LinkedEnvironmentsSettings
          environmentId={hostId}
          environmentLabel={null}
          isSearchTarget={false}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("heading", { name: "boat-task" })).toBeVisible();
  });

  it("leaves a list that is still loading to answer", async () => {
    setup();
    // useLiveRefresh remembers each view's last read across mounts, so this view gets its own host.
    const loadingHostId = EnvironmentId.make("mac-loading");
    let answer = () => {};
    server.answer = new Promise((resolve) => {
      answer = resolve;
    });
    server.links = [vmLink];
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <LinkedEnvironmentsSettings
          environmentId={loadingHostId}
          environmentLabel={null}
          isSearchTarget={false}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByRole("status")).toBeVisible();

    answer();
    await expect.element(screen.getByRole("heading", { name: "boat-task" })).toBeVisible();
    expect(server).toMatchObject({ started: 1, interrupted: 0 });
  });
});
