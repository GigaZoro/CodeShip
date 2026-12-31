// Recompiling the optimized useAtom dependency can skip a hook when the dialog rerenders.
// @test-input ../../../vite/browserTestCache.ts
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { EnvironmentId, PeerLinkError, type PeerLinkSummary } from "@t3tools/contracts";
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
import { act, render } from "../../../test/render";
import { SidebarMachineStrip } from "../sidebar/SidebarMachineStrip";
import { SidebarNavRailFleetItem } from "../sidebar/SidebarNavRail";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { AddLinkedMachineDialogHost } from "./AddLinkedMachineAction";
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
const secondLink: PeerLinkSummary = {
  ...vmLink,
  environmentId: EnvironmentId.make("second"),
  label: "Studio",
  urls: ["http://127.0.0.1:3774"],
};

// What the host's `peerLinks.list` answers. The CLI and agents link machines without this client.
const server = vi.hoisted(() => ({
  links: [] as Array<PeerLinkSummary>,
  otherLinks: [] as Array<PeerLinkSummary>,
  offlineMachine: false,
  legacyNames: false,
  namesFailure: null as Promise<void> | null,
  started: 0,
  interrupted: 0,
  answer: Promise.resolve(),
}));

function setup() {
  server.links = [];
  server.otherLinks = [];
  server.offlineMachine = false;
  server.legacyNames = false;
  server.namesFailure = null;
  server.started = 0;
  server.interrupted = 0;
  server.answer = Promise.resolve();
}

const savedAtom = Atom.make(false).pipe(Atom.keepAlive);
const connectedAtom = Atom.make(true).pipe(Atom.keepAlive);

vi.mock(import("../sidebar/useSidebarMachines"), () => ({
  useSidebarMachines: () => {
    const saved = useAtomValue(savedAtom);
    const connected = useAtomValue(connectedAtom);
    const isOffline = (id: EnvironmentId) => id === hostId || (id === pairingHostId && !connected);
    return [
      { environmentId: pairingHostId, label: "Desk" },
      ...(saved ? [vmLink] : []),
      ...(server.offlineMachine ? [{ environmentId: hostId, label: "Laptop" }] : []),
    ].map(({ environmentId, label }) => ({
      environmentId,
      label,
      name: label,
      machineKind: "server" as const,
      disconnected: isOffline(environmentId),
      availability: isOffline(environmentId) ? ("offline" as const) : ("live" as const),
      enabled: true,
      lastSeenAt: null,
    }));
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
  const names = AtomModule.make(
    EffectModule.gen(function* () {
      const failure = server.namesFailure;
      if (failure) {
        yield* EffectModule.promise(() => failure);
        return yield* new PeerLinkError({ reason: "incompatible", message: "Names unavailable" });
      }
      return {
        links: server.links
          .filter((link) => DateTime.isGreaterThan(link.expiresAt, DateTime.nowUnsafe()))
          .map(({ environmentId, label }) => ({ environmentId, label })),
        ...(server.legacyNames ? {} : { hasStoredLinks: server.links.length > 0 }),
      };
    }),
  );
  const lists = AtomModule.make((get) => [
    ...(server.otherLinks.length ? [AsyncResult.success({ links: server.otherLinks })] : []),
    get(list),
  ]);
  return {
    ...actual,
    usePeerLinkHosts: () =>
      [
        ...(server.otherLinks.length ? [{ environmentId: hostId, label: "Other" }] : []),
        ...(useAtomValue(connectedAtom) ? [{ environmentId: pairingHostId, label: "Desk" }] : []),
      ] as never,
    useOffersLinkedEnvironments: () => true,
    peerLinkListsAtom: () => lists,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      list: (() => list) as never,
      names: (() => names) as never,
      link: { ...actual.peerLinkEnvironment.link, permissionAtom: () => denied },
      unlink: { ...actual.peerLinkEnvironment.unlink, permissionAtom: () => denied },
    },
  };
});

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: () => new Set([pairingHostId]),
  useEnvironmentScope: () => true,
}));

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
    registry,
    settings: (
      <RegistryContext value={registry}>
        <AddLinkedMachineDialogHost />
        <LinkedEnvironmentsSettings
          environmentId={pairingHostId}
          environmentLabel={null}
          isSearchTarget={false}
        />
      </RegistryContext>
    ),
    strip: (
      <RegistryContext value={registry}>
        <AddLinkedMachineDialogHost />
        <SidebarProvider>
          <div className="fixed bottom-0 start-0 w-64">
            <SidebarMachineStrip />
          </div>
          <div className="fixed bottom-20 start-0">
            <SidebarMenu>
              <SidebarNavRailFleetItem isActive={false} onOpenMonitoring={() => {}} />
            </SidebarMenu>
          </div>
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

  it.each([
    { width: 390, trigger: /^Machines:/ },
    { width: 1024, trigger: /^Fleet$/ },
  ])(
    "keeps the manual form above the machine list at $width px and restores focus",
    async ({ width, trigger }) => {
      await page.viewport(width, 780);
      using flow = pairing(false);
      server.links.push(
        ...Array.from({ length: 5 }, (_, i) => ({
          ...vmLink,
          label: `Guest ${i}`,
          environmentId: EnvironmentId.make(`guest-${i}`),
        })),
      );
      await using screen = await render(flow.strip);
      const opener = screen.getByRole("button", { name: trigger });
      await opener.click();
      const list = page.getByRole("dialog", { name: "Machines" });
      const add = list.getByRole("button", { name: "Add to this app" }).first();
      await expect.element(add).toHaveAccessibleDescription(vmLink.label);
      (add.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      const dialog = page.getByRole("dialog", { name: "Add boat-task to this app" });
      const field = dialog.getByRole("textbox", { name: "Pairing code" });
      await expect.element(field).toHaveFocus();
      await expect.poll(() => document.querySelector('[data-slot="popover-popup"]')).toBeNull();
      for (const control of [
        field,
        dialog.getByRole("button", { name: "Cancel" }),
        dialog.getByRole("button", { name: "Add to this app" }),
      ]) {
        const { x, y, width, height } = control.element().getBoundingClientRect();
        expect(
          dialog.element().contains(document.elementFromPoint(x + width / 2, y + height / 2)),
        ).toBe(true);
      }
      await userEvent.keyboard("{Escape}");
      await expect.element(opener).toHaveFocus();
      expect(flow.request).not.toHaveBeenCalled();
    },
  );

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
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[data-slot="popover-popup"]')).toBeNull();
    probe.resolve(false);

    const dialog = page.getByRole("dialog", { name: "Add boat-task to this app" });
    await expect
      .element(dialog.getByRole("textbox", { name: "Address" }))
      .toHaveValue(vmLink.urls[0]!);
    expect(flow.save).not.toHaveBeenCalled();
  });

  it("offers one action via the eligible host when two hosts link to the same machine", async () => {
    using flow = pairing();
    server.otherLinks = [{ ...vmLink, access: "auto" }];
    await using screen = await render(flow.strip);
    await screen.getByRole("button", { name: /^Machines:/ }).click();
    const list = page.getByRole("dialog", { name: "Machines" });
    await expect.element(list.getByText("Linked via Desk")).toBeVisible();
    expect(list.getByRole("button", { name: "Add to this app" }).elements()).toHaveLength(1);
    await list.getByRole("button", { name: "Add to this app" }).click();
    await expect.poll(() => flow.saved).toBe(true);
    expect(flow.request.mock.calls.map(([, input]) => input.environmentId)).toEqual([
      pairingHostId,
    ]);
  });

  it("shows a progress row while the linked machine list is loading", async () => {
    using flow = pairing();
    const answer = Promise.withResolvers<void>();
    server.answer = answer.promise;
    await using screen = await render(flow.strip);
    await screen.getByRole("button", { name: /^Machines:/ }).click();
    const list = page.getByRole("dialog", { name: "Machines" });
    await expect.element(list).toBeVisible();
    expect(list.getByText("Loading linked environments…").elements()).toHaveLength(1);
    answer.resolve();
    await expect.element(list.getByText(vmLink.label)).toBeVisible();
  });

  it("keeps the single-machine footer clear when the host has no links", async () => {
    using flow = pairing();
    server.links = [];
    await using screen = await render(flow.strip);
    expect(screen.getByRole("button", { name: /^Machines:/ }).elements()).toHaveLength(0);
    expect(server.started).toBe(0);
  });

  it("keeps the open list and its focus when a failed names read retries", async () => {
    using flow = pairing();
    server.namesFailure = Promise.resolve();
    await using screen = await render(flow.strip);
    await screen.getByRole("button", { name: /^Machines:/ }).click();
    const list = page.getByRole("dialog", { name: "Machines" });
    const add = list.getByRole("button", { name: "Add to this app" });
    await expect.element(add).toBeVisible();
    const button = add.element() as HTMLElement;
    button.focus();
    const retry = Promise.withResolvers<void>();
    server.namesFailure = retry.promise;
    const names = peerLinkEnvironment.names({ environmentId: pairingHostId, input: {} });
    try {
      await act(() => flow.registry.refresh(names));
      expect(flow.registry.get(names).waiting).toBe(true);
      expect(list.elements()).toHaveLength(1);
      expect(document.activeElement === button).toBe(true);
    } finally {
      retry.resolve();
    }
    await expect.poll(() => flow.registry.get(names).waiting).toBe(false);
    expect(document.activeElement === button).toBe(true);
  });

  it("keeps the open list and its focus while the only saved machine reconnects", async () => {
    using flow = pairing();
    await using screen = await render(flow.strip);
    const trigger = screen.getByRole("button", { name: /^Machines:/ });
    await trigger.click();
    const list = page.getByRole("dialog", { name: "Machines" });
    const add = list.getByRole("button", { name: "Add to this app" });
    await expect.element(add).toBeVisible();
    (add.element() as HTMLElement).focus();

    await act(() => flow.registry.set(connectedAtom, false));

    await expect.element(add).not.toBeInTheDocument();
    expect(list.elements()).toHaveLength(1);
    expect(trigger.elements()).toHaveLength(1);
    await expect.poll(() => list.element().contains(document.activeElement)).toBe(true);

    await act(() => flow.registry.set(connectedAtom, true));
    await expect.element(add).toBeVisible();
  });

  it.each([/^Machines:/, /^Fleet$/])(
    "tabs through linked and saved actions in visual order from %s",
    async (trigger) => {
      using flow = pairing();
      server.offlineMachine = true;
      await using screen = await render(flow.strip);
      await screen.getByRole("button", { name: trigger }).click();
      const list = page.getByRole("dialog", { name: "Machines" });
      const add = list.getByRole("button", { name: "Add to this app" });
      const dismiss = list.getByRole("button", { name: "Dismiss boat-task on this device" });
      const reconnect = list.getByRole("button", { name: "Reconnect" });
      await expect.element(add).toBeVisible();
      const first = add.element() as HTMLElement;
      expect(first.getBoundingClientRect().top).toBeLessThan(
        reconnect.element().getBoundingClientRect().top,
      );
      first.focus();
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement === dismiss.element()).toBe(true);
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement === reconnect.element()).toBe(true);
    },
  );

  it.each([false, true])(
    "offers an expired link in the single-machine footer with legacy names %s",
    async (legacyNames) => {
      using flow = pairing();
      server.legacyNames = legacyNames;
      server.links = [{ ...vmLink, expiresAt: DateTime.makeUnsafe(0), status: "expired" }];
      await using screen = await render(flow.strip);
      const trigger = screen.getByRole("button", { name: /^Machines:/ });
      expect(trigger.elements()).toHaveLength(1);
      expect(server.started).toBe(0);
      await trigger.click();
      await page.getByRole("button", { name: "Add to this app" }).click();
      const form = page.getByRole("dialog", { name: "Add boat-task to this app" });
      await expect
        .element(form.getByRole("textbox", { name: "Address" }))
        .toHaveValue(vmLink.urls[0]!);
      expect(flow.request).not.toHaveBeenCalled();
      expect(flow.saved).toBe(false);
    },
  );

  it("keeps both addresses when two Add attempts need manual pairing", async () => {
    using flow = pairing();
    server.links = [vmLink, secondLink];
    const first = Promise.withResolvers<boolean>();
    const second = Promise.withResolvers<boolean>();
    flow.request.mockImplementation((_, { input }) =>
      Effect.succeed({
        ...(input.environmentId === vmLink.environmentId ? vmLink : secondLink),
        type: "credential",
        credential: "",
      }),
    );
    flow.probe.mockImplementation((_, { environmentId }) =>
      Effect.promise(() =>
        environmentId === vmLink.environmentId ? first.promise : second.promise,
      ),
    );
    await using screen = await render(flow.strip);
    await screen.getByRole("button", { name: /^Machines:/ }).click();
    const add = page.getByRole("button", { name: "Add to this app" });
    await add.first().click();
    await add.first().click();
    await expect.poll(() => flow.probe.mock.calls.length).toBe(2);
    first.resolve(false);
    const form = page.getByRole("dialog", { name: "Add boat-task to this app" });
    await expect
      .element(form.getByRole("textbox", { name: "Address" }))
      .toHaveValue(vmLink.urls[0]!);
    second.resolve(false);
    await form.getByRole("button", { name: "Cancel" }).click();
    const next = page.getByRole("dialog", { name: "Add Studio to this app" });
    await expect
      .element(next.getByRole("textbox", { name: "Address" }))
      .toHaveValue(secondLink.urls[0]!);
    await expect.element(next.getByRole("textbox", { name: "Pairing code" })).toHaveValue("");
    expect(flow.saved).toBe(false);
  });

  it.each([
    { trigger: /^Machines:/, count: 0 },
    { trigger: /^Machines:/, count: 2 },
    { trigger: /^Fleet$/, count: 0 },
    { trigger: /^Fleet$/, count: 2 },
  ])(
    "keeps Reconnect still in $trigger when loading resolves to $count suggestions",
    async ({ count, trigger }) => {
      using flow = pairing();
      server.offlineMachine = true;
      server.links = [vmLink, secondLink].slice(0, count);
      const answer = Promise.withResolvers<void>();
      server.answer = answer.promise;
      await using screen = await render(flow.strip);
      await screen.getByRole("button", { name: trigger }).click();
      const list = page.getByRole("dialog", { name: "Machines" });
      const loading = list.getByText("Loading linked environments…");
      await expect.element(loading).toBeVisible();
      const reconnect = list.getByRole("button", { name: "Reconnect" });
      const fromAnchor = () =>
        Math.round(
          list.element().getBoundingClientRect().bottom -
            reconnect.element().getBoundingClientRect().bottom,
        );
      const before = fromAnchor();
      answer.resolve();
      await expect.element(loading).not.toBeInTheDocument();
      expect(list.getByRole("button", { name: "Add to this app" }).elements()).toHaveLength(count);
      expect(fromAnchor()).toBe(before);
    },
  );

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
