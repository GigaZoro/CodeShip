import { describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { proofKeyLostError, proofKeyLostWhileRetrying } from "../connection/errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "../connection/model.ts";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "./presentation.ts";
import type { EnvironmentCatalogState } from "./connections.ts";

const FIRST = EnvironmentId.make("first");
const SECOND = EnvironmentId.make("second");
function entry(environmentId: EnvironmentId, label = environmentId as string) {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  };
}
function config(
  cwd = "/workspace",
  capabilities: { pullRequests?: boolean } = { pullRequests: true },
): ServerConfig {
  return {
    cwd,
    environment: { capabilities, platform: { machine: "desktop" } },
  } as ServerConfig;
}
function harness() {
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [FIRST, entry(FIRST)],
      [SECOND, entry(SECOND)],
    ]),
  });
  const configs = Atom.family((_id: EnvironmentId) => Atom.make<ServerConfig | null>(config()));
  const state = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  const full = createEnvironmentPresentationAtoms({
    catalogValueAtom: catalog,
    stateAtom: () => state,
    serverConfigValueAtom: configs,
  });
  const summaries = createEnvironmentSummaryAtoms({
    catalogValueAtom: catalog,
    presentationAtom: full.presentationAtom,
  });
  return { catalog, configs, state, full, ...summaries, registry: AtomRegistry.make() };
}

describe("environment summary subscriptions", () => {
  it("tracks loaded configs across environments, config loss and removal", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      h.registry.set(h.configs(FIRST), null);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.configs(FIRST), config());
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), config());
      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([{ environmentId: FIRST, label: "first" }]);
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [SECOND, entry(SECOND)],
          [FIRST, entry(FIRST)],
        ]),
      });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.catalog, { isReady: true, entries: new Map() });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([]);
      expect(h.registry.get(h.environmentsAtom)).toEqual([]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("pull request support", () => {
  const supported = (h: ReturnType<typeof harness>) => h.registry.get(h.pullRequestsSupportedAtom);

  it("follows the advertised capability, not whether a config has loaded", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      h.registry.set(h.configs(FIRST), null);
      h.registry.set(h.configs(SECOND), null);
      expect(supported(h)).toBe(false);

      h.registry.set(h.configs(FIRST), config("/a", { pullRequests: false }));
      expect(supported(h)).toBe(false);

      h.registry.set(h.configs(FIRST), config("/a", {}));
      expect(supported(h)).toBe(false);

      h.registry.set(h.configs(SECOND), config("/b", { pullRequests: true }));
      expect(supported(h)).toBe(true);

      h.registry.set(h.configs(SECOND), config("/b", { pullRequests: false }));
      expect(supported(h)).toBe(false);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("presentations with providers", () => {
  it("leaves out disabled connections until they are re-enabled", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const withSecond = (enabled: boolean): EnvironmentCatalogState => ({
      isReady: true,
      entries: new Map([
        [FIRST, entry(FIRST)],
        [SECOND, { ...entry(SECOND), enabled }],
      ]),
    });
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.configs(SECOND), config("/second"));
      h.registry.set(h.catalog, withSecond(false));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
      expect(h.registry.get(h.full.presentationsAtom).has(SECOND)).toBe(true);
      h.registry.set(h.catalog, withSecond(true));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(atom).get(SECOND)?.serverConfig?.cwd).toBe("/second");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("leaves out unsupported environments", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map<EnvironmentId, ConnectionCatalogEntry>([
          [FIRST, entry(FIRST)],
          [SECOND, { ...entry(SECOND), unsupportedReason: "Server is too old." }],
        ]),
      });
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("follows refused routes when nothing else about the connection changes", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.state, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE }));
      expect(h.registry.get(atom).get(FIRST)?.refusedRouteIds).toEqual([]);
      h.registry.set(
        h.state,
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, refusedRouteIds: ["direct"] }),
      );
      expect(h.registry.get(atom).get(FIRST)?.refusedRouteIds).toEqual(["direct"]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("connection presentation", () => {
  it("presents an enabled environment as connecting until its supervisor reports", () => {
    const h = harness();
    const phase = () => h.registry.get(h.full.presentationAtom(FIRST))?.connection.phase;
    const stop = h.registry.subscribe(h.full.presentationAtom(FIRST), () => {});
    try {
      expect(phase()).toBe("connecting");
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([[FIRST, { ...entry(FIRST), enabled: false }]]),
      });
      expect(phase()).toBe("available");
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      h.registry.set(h.state, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE }));
      expect(phase()).toBe("available");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("asks to pair again only for a lost key, never for a revoked sign-in", () => {
    const h = harness();
    const blocked = (lastFailure: ConnectionBlockedError) =>
      AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "blocked" as const,
        lastFailure,
      });
    const needsPairing = () =>
      h.registry.get(h.environmentsAtom).find((environment) => environment.environmentId === FIRST)
        ?.needsPairing;
    const stop = h.registry.subscribe(h.environmentsAtom, () => {});
    try {
      h.registry.set(h.state, blocked(proofKeyLostError()));
      expect(needsPairing()).toBe(true);
      h.registry.set(
        h.state,
        blocked(
          new ConnectionBlockedError({
            reason: "authentication",
            detail: "Revoked.",
            hop: "server",
          }),
        ),
      );
      expect(needsPairing()).toBe(false);
      h.registry.set(h.state, blocked(proofKeyLostError()));
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([[FIRST, { ...entry(FIRST), enabled: false }]]),
      });
      expect(needsPairing()).toBe(false);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("keeps asking to pair again while another route of the host retries", () => {
    const h = harness();
    const lost = proofKeyLostWhileRetrying(
      proofKeyLostError(),
      new ConnectionTransientError({ reason: "network", detail: "Unreachable." }),
    );
    const state = (phase: "backoff" | "connecting" | "connected") =>
      AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase,
        lastFailure: lost,
      });
    const needsPairing = () =>
      h.registry.get(h.environmentsAtom).find((environment) => environment.environmentId === FIRST)
        ?.needsPairing;
    const stop = h.registry.subscribe(h.environmentsAtom, () => {});
    try {
      const seen = (["backoff", "connecting", "connected"] as const).map((phase) => {
        h.registry.set(h.state, state(phase));
        return needsPairing();
      });

      expect(seen).toEqual([true, true, false]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("remembers when a machine was last connected until it connects again", () => {
    const h = harness();
    const connected = { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: "connected" as const };
    const lastSeenAt = () => h.registry.get(h.full.presentationAtom(FIRST))?.lastSeenAt;
    const summaryLastSeenAt = () =>
      h.registry.get(h.environmentsAtom).find((environment) => environment.environmentId === FIRST)
        ?.lastSeenAt;
    const stop = h.registry.subscribe(h.environmentsAtom, () => {});
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      expect(lastSeenAt()).toBeNull();
      h.registry.set(h.state, AsyncResult.success(connected));
      expect(lastSeenAt()).toBeNull();
      now.mockReturnValue(5_000);
      h.registry.set(
        h.state,
        AsyncResult.success({ ...connected, phase: "backoff" as const, attempt: 2 }),
      );
      expect(lastSeenAt()).toBe(5_000);
      expect(summaryLastSeenAt()).toBe(5_000);
      now.mockReturnValue(9_000);
      h.registry.set(h.state, AsyncResult.success({ ...connected, phase: "offline" as const }));
      expect(lastSeenAt()).toBe(5_000);
      h.registry.set(h.state, AsyncResult.success(connected));
      expect(lastSeenAt()).toBeNull();
    } finally {
      now.mockRestore();
      stop();
      h.registry.dispose();
    }
  });
});

describe("profile machine accent overrides", () => {
  it("follows the connected servers' profile, so a reset is not undone by an offline copy", () => {
    const catalog = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [FIRST, entry(FIRST)],
        [SECOND, entry(SECOND)],
      ]),
    });
    const profileConfig = (deviceSettingsProfile: Record<string, unknown>) =>
      ({
        ...config(),
        settings: { followSharedSettings: true, deviceSettingsProfile },
      }) as unknown as ServerConfig;
    const configs = Atom.family((id: EnvironmentId) =>
      Atom.make<ServerConfig | null>(
        id === FIRST
          ? profileConfig({ machineAccentOverrides: {} })
          : profileConfig({ machineAccentOverrides: { [FIRST]: "#86198f" } }),
      ),
    );
    const connected = Atom.make(
      AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connected" as const,
      }),
    );
    const offline = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE));
    const atoms = createEnvironmentPresentationAtoms({
      catalogValueAtom: catalog,
      stateAtom: (id) => (id === FIRST ? connected : offline),
      serverConfigValueAtom: configs,
    });
    const registry = AtomRegistry.make();
    const stop = registry.subscribe(atoms.machineAccentsAtom, () => {});
    try {
      expect(registry.get(atoms.machineAccentsAtom).get(FIRST)?.color).not.toBe("#86198f");
    } finally {
      stop();
      registry.dispose();
    }
  });
});
