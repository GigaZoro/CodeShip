import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
  type ServerSettingsPatch,
  type SharedSettingsShare,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";

import {
  filterSharedServerPatch,
  type MachineSettingsWrite,
  persistSharedSettingsWrites,
  planSharedSettingsWrites,
  settleSharedSettingsWrite,
} from "./sharedSettings.ts";

describe("filterSharedServerPatch", () => {
  it("holds the restart preference until the target's config loads", () => {
    const patch = { continueThreadsAfterServerUpdate: true, sidebarAutoSettleAfterDays: 7 };
    expect(filterSharedServerPatch(patch, undefined)).toEqual({ sidebarAutoSettleAfterDays: 7 });
    expect(filterSharedServerPatch(patch, DEFAULT_SERVER_SETTINGS)).toEqual(patch);
  });

  it.each([true, false])(
    "resets a disabled default provider only on the originating environment (%s)",
    (targetIsSource) => {
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          codex: { driver: ProviderDriverKind.make("codex"), enabled: false, config: {} },
          claudeAgent: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: {},
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
      };
      const patch = {
        textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
        continueThreadsAfterServerUpdate: true,
        sidebarAutoSettleAfterDays: 7,
      };
      expect(filterSharedServerPatch(patch, settings, settings, targetIsSource)).toEqual({
        ...(targetIsSource
          ? { textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection }
          : {}),
        continueThreadsAfterServerUpdate: true,
        sidebarAutoSettleAfterDays: 7,
      });
    },
  );

  it.each(["missing", "disabled", "different-driver", "enabled"] as const)(
    "shares a custom model only when its target provider is enabled (%s)",
    (availability) => {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const selection = {
        instanceId,
        model: "gpt-5.6-luna",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      const instance = {
        driver: ProviderDriverKind.make(
          availability === "different-driver" ? "claudeAgent" : "codex",
        ),
        enabled: availability !== "disabled",
        config: {},
      };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: availability === "missing" ? {} : { [instanceId]: instance },
      };
      const patch = { sidebarAutoSettleAfterDays: 7, textGenerationModelSelection: selection };
      const sourceSettings = {
        ...settings,
        providerInstances: {
          [instanceId]: { ...instance, driver: ProviderDriverKind.make("codex"), enabled: true },
        },
      };
      expect(filterSharedServerPatch(patch, settings, sourceSettings)).toEqual(
        availability === "enabled" ? patch : { sidebarAutoSettleAfterDays: 7 },
      );
    },
  );
});

describe("saving a change for all machines", () => {
  const machine = (
    id: string,
    options: {
      readonly follows?: boolean;
      readonly connected?: boolean;
      /** A server from before `server.shareSettings`. */
      readonly older?: boolean;
      readonly quotaAwareAuto?: boolean;
      readonly backgroundTextAuto?: boolean;
    } = {},
  ) => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: {
      phase: options.connected === false ? ("offline" as const) : ("connected" as const),
    },
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, followSharedSettings: options.follows === true },
      environment: {
        capabilities: {
          shareSettings: options.older !== true,
          quotaAwareAuto: options.quotaAwareAuto === true,
          backgroundTextAuto: options.backgroundTextAuto === true,
        },
      },
    },
  });
  const mac = machine("Mac", { follows: true });
  const pc = machine("PC", { follows: true });
  const vps = machine("VPS", { follows: true, connected: false });
  const cpc = machine("CPC");
  const writeTo = (
    target: ReturnType<typeof machine>,
    patch: ServerSettingsPatch,
  ): MachineSettingsWrite => ({ environmentId: target.environmentId, label: target.label, patch });
  const plan = (
    machines: ReadonlyArray<ReturnType<typeof machine>>,
    patch: ServerSettingsPatch,
    origin: ReturnType<typeof machine> | null,
  ) =>
    planSharedSettingsWrites({
      machines,
      writes: machines
        .filter((target) => target.connection.phase === "connected")
        .map((target) => writeTo(target, patch)),
      origin: origin?.environmentId ?? null,
      sharedPatch: () => patch,
      writeFor: ({ environmentId, label }) => ({ environmentId, label, patch: {} }),
    });
  const oldMac = machine("Old Mac", { follows: true, older: true });
  const oldPc = machine("Old PC", { follows: true, older: true });
  const summary = (planned: ReturnType<typeof plan>) => ({
    writes: planned.writes.map(({ label, patch }) => ({ label, patch })),
    authority: planned.share?.authority ?? null,
    stampedBy: planned.share?.stampedBy ?? null,
    offlineFollowers: planned.offlineFollowers,
    noFollowerConnected: planned.noFollowerConnected,
  });

  it.each([
    [
      "reaches only followers, saved first by the edited one",
      [mac, pc, vps, cpc],
      { snoozeLimitedThreads: true, worktreesDirectory: "/work" },
      pc,
      {
        writes: [
          { label: "PC", patch: { snoozeLimitedThreads: true, worktreesDirectory: "/work" } },
          { label: "Mac", patch: { worktreesDirectory: "/work" } },
          { label: "CPC", patch: { worktreesDirectory: "/work" } },
        ],
        authority: pc.environmentId,
        stampedBy: "server",
        offlineFollowers: ["VPS"],
        noFollowerConnected: false,
      },
    ],
    [
      "is saved first by another follower when the edited machine does not follow",
      [cpc, mac],
      { snoozeLimitedThreads: true },
      cpc,
      {
        writes: [{ label: "Mac", patch: { snoozeLimitedThreads: true } }],
        authority: mac.environmentId,
        stampedBy: "server",
        offlineFollowers: [],
        noFollowerConnected: false,
      },
    ],
    [
      "never reaches a machine that does not follow while every follower is offline",
      [cpc, vps],
      { snoozeLimitedThreads: true },
      cpc,
      {
        writes: [],
        authority: null,
        stampedBy: null,
        offlineFollowers: ["VPS"],
        noFollowerConnected: true,
      },
    ],
    [
      "is saved first by a follower that stamps changes, past an older edited one",
      [oldMac, pc],
      { snoozeLimitedThreads: true },
      oldMac,
      {
        writes: [
          { label: "PC", patch: { snoozeLimitedThreads: true } },
          { label: "Old Mac", patch: {} },
        ],
        authority: pc.environmentId,
        stampedBy: "server",
        offlineFollowers: [],
        noFollowerConnected: false,
      },
    ],
    [
      "is stamped here, whole values to every follower, while no follower stamps changes",
      [oldMac, oldPc, cpc],
      { snoozeLimitedThreads: true, worktreesDirectory: "/work" },
      oldPc,
      {
        writes: [
          { label: "Old PC", patch: { worktreesDirectory: "/work", snoozeLimitedThreads: true } },
          { label: "Old Mac", patch: { worktreesDirectory: "/work", snoozeLimitedThreads: true } },
          { label: "CPC", patch: { worktreesDirectory: "/work" } },
        ],
        authority: oldPc.environmentId,
        stampedBy: "client",
        offlineFollowers: [],
        noFollowerConnected: false,
      },
    ],
    [
      "is a plain edit of every machine when none follows",
      [cpc, machine("Laptop")],
      { snoozeLimitedThreads: true },
      cpc,
      {
        writes: [
          { label: "CPC", patch: { snoozeLimitedThreads: true } },
          { label: "Laptop", patch: { snoozeLimitedThreads: true } },
        ],
        authority: null,
        stampedBy: null,
        offlineFollowers: [],
        noFollowerConnected: false,
      },
    ],
    [
      "is a plain edit when it sets no shared setting",
      [mac, cpc],
      { worktreesDirectory: "/work" },
      mac,
      {
        writes: [
          { label: "Mac", patch: { worktreesDirectory: "/work" } },
          { label: "CPC", patch: { worktreesDirectory: "/work" } },
        ],
        authority: null,
        stampedBy: null,
        offlineFollowers: [],
        noFollowerConnected: false,
      },
    ],
  ] as const)("%s", (_name, machines, patch, origin, expected) => {
    expect(summary(plan(machines, patch, origin))).toEqual(expected);
  });

  const stamped: SharedSettingsShare = {
    stamp: { updatedAt: "2026-11-11T12:00:00.000Z", origin: mac.environmentId },
    values: [
      { key: "snoozeLimitedThreads", value: true },
      { key: "settingFromANewerBuild", value: { kept: true } },
    ],
  };
  const success = <A>(value: A) => ({ _tag: "Success" as const, value });

  it("sends the other followers the stamp and values the first one saved, as it sent them", async () => {
    const saved: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, snoozeLimitedThreads: true };
    const share = vi.fn(async (_request: unknown) => success({ settings: saved, share: stamped }));
    const update = vi.fn(async (_request: { environmentId: EnvironmentId }) => success(saved));
    const outcomes = await persistSharedSettingsWrites(
      plan([mac, pc, cpc], { snoozeLimitedThreads: true, worktreesDirectory: "/work" }, mac),
      { update, share },
    );
    expect(share.mock.calls).toEqual([
      [
        {
          environmentId: mac.environmentId,
          input: { patch: { snoozeLimitedThreads: true, worktreesDirectory: "/work" } },
        },
      ],
    ]);
    // The machine outside the group is written meanwhile; the follower waits for the stamp.
    expect(update.mock.calls.map(([request]) => request)).toEqual([
      { environmentId: cpc.environmentId, input: { patch: { worktreesDirectory: "/work" } } },
      {
        environmentId: pc.environmentId,
        input: { patch: { worktreesDirectory: "/work" }, share: stamped },
      },
    ]);
    // A follower is checked against the value it was stamped with.
    expect(outcomes.map(({ write, sent }) => [write.label, sent])).toEqual([
      ["Mac", { snoozeLimitedThreads: true, worktreesDirectory: "/work" }],
      ["PC", { worktreesDirectory: "/work", snoozeLimitedThreads: true }],
      ["CPC", { worktreesDirectory: "/work" }],
    ]);
  });

  it("sends an older follower the first one's stamp, with the values in its patch", async () => {
    const saved: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, snoozeLimitedThreads: true };
    const update = vi.fn(async (_request: { environmentId: EnvironmentId }) => success(saved));
    await persistSharedSettingsWrites(plan([mac, oldPc], { snoozeLimitedThreads: true }, mac), {
      update,
      share: async () => success({ settings: saved, share: stamped }),
    });
    expect(update.mock.calls.map(([request]) => request)).toEqual([
      {
        environmentId: oldPc.environmentId,
        input: { patch: { snoozeLimitedThreads: true }, share: stamped.stamp },
      },
    ]);
  });

  it("stamps fresh Auto on a capable follower and sends older followers only supported values", async () => {
    const capable = machine("Auto", { follows: true, quotaAwareAuto: true });
    const selection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "astra",
      quotaAwareAuto: true,
    };
    const patch = { defaultModelSelection: selection, snoozeLimitedThreads: true };
    const saved = { ...DEFAULT_SERVER_SETTINGS, ...patch };
    const protectedShare = {
      ...stamped,
      values: [
        ...stamped.values,
        { key: "defaultModelSelection", value: { quotaAwareAuto: selection } },
      ],
    };
    const update = vi.fn(async (_request: unknown) => success(saved));
    const share = vi.fn(async (_request: unknown) =>
      success({ settings: saved, share: protectedShare }),
    );
    const planned = plan([mac, capable, oldPc], patch, mac);
    expect(planned.share?.authority).toBe(capable.environmentId);
    const savedGroup = await persistSharedSettingsWrites(planned, { update, share });
    expect(
      savedGroup
        .filter(({ write }) => write.environmentId !== capable.environmentId)
        .map(({ sent }) => sent),
    ).toEqual([{ snoozeLimitedThreads: true }, { snoozeLimitedThreads: true }]);
    expect(update).toHaveBeenCalledWith({
      environmentId: mac.environmentId,
      input: { patch: {}, share: protectedShare },
    });
    expect(update).toHaveBeenCalledWith({
      environmentId: oldPc.environmentId,
      input: { patch: { snoozeLimitedThreads: true }, share: stamped.stamp },
    });
    update.mockClear();
    share.mockClear();
    share.mockResolvedValueOnce(
      success({ settings: saved, share: { ...protectedShare, values: [...stamped.values] } }),
    );
    const unsupported = await persistSharedSettingsWrites(plan([mac, oldPc], patch, mac), {
      update,
      share,
    });
    expect(unsupported.some(({ result }) => result._tag === "Failure")).toBe(true);
    expect(share).toHaveBeenCalledWith({
      environmentId: mac.environmentId,
      input: { patch: { snoozeLimitedThreads: true } },
    });
    expect(update).toHaveBeenCalledWith({
      environmentId: oldPc.environmentId,
      input: { patch: { snoozeLimitedThreads: true }, share: stamped.stamp },
    });
    update.mockClear();
    const plain = await persistSharedSettingsWrites(
      plan([cpc], { ...patch, worktreesDirectory: "/work" }, cpc),
      { update, share },
    );
    expect(plain[0]?.result._tag).toBe("Failure");
    expect(update).toHaveBeenCalledWith({
      environmentId: cpc.environmentId,
      input: { patch: { snoozeLimitedThreads: true, worktreesDirectory: "/work" } },
    });
    const pin = { ...selection, quotaAwareAuto: false };
    const roles = {
      delegatedTaskModelSelections: { implementation: selection, review: pin },
    };
    expect(plan([cpc], roles, cpc).writes[0]?.patch).toEqual({
      delegatedTaskModelSelections: { review: pin },
    });
    const direct = machine("Direct", { quotaAwareAuto: true });
    expect(plan([direct], roles, direct).writes[0]?.patch).toEqual(roles);
  });

  it("sends background Auto only to servers that advertise it, including overrides and stamped writes", async () => {
    const chatOnly = machine("Chat", { follows: true, quotaAwareAuto: true });
    const capable = machine("Background", {
      follows: true,
      quotaAwareAuto: true,
      backgroundTextAuto: true,
    });
    const pin = DEFAULT_SERVER_SETTINGS.textGenerationModelSelection;
    const auto = { ...pin, quotaAwareAuto: true };
    const project = ProjectId.make("project");
    const both = {
      textGenerationModelSelection: auto,
      sourceControlWriterModelSelection: auto,
      reviewGuideModelSelection: auto,
      defaultModelSelection: auto,
    };
    const patch = {
      ...both,
      projectSettingsOverrides: { [project]: { ...both, reviewGuideModelSelection: pin } },
    };
    const planned = plan([chatOnly, capable], patch, chatOnly);
    expect(planned.share?.authority).toBe(capable.environmentId);
    expect(planned.writes.find((w) => w.environmentId === chatOnly.environmentId)?.patch).toEqual({
      projectSettingsOverrides: {
        [project]: { defaultModelSelection: auto, reviewGuideModelSelection: pin },
      },
    });
    const saved = { ...DEFAULT_SERVER_SETTINGS, ...both };
    const update = vi.fn(async (_request: unknown) => success(saved));
    const values = Object.keys(both).map((key) => ({
      key,
      value:
        key === "defaultModelSelection" ? { quotaAwareAuto: auto } : { backgroundTextAuto: auto },
    }));
    await persistSharedSettingsWrites(planned, {
      update,
      share: async () => success({ settings: saved, share: { stamp: stamped.stamp, values } }),
    });
    expect(update).toHaveBeenCalledWith({
      environmentId: chatOnly.environmentId,
      input: {
        patch: planned.writes.find((w) => w.environmentId === chatOnly.environmentId)?.patch,
        share: {
          stamp: stamped.stamp,
          values: values.filter(({ key }) => key === "defaultModelSelection"),
        },
      },
    });
    expect(plan([chatOnly], both, chatOnly).writes[0]?.patch).toEqual({
      defaultModelSelection: auto,
    });
  });

  it("stamps a change itself and sends it to every follower at once", async () => {
    const update = vi.fn(async (_request: { environmentId: EnvironmentId }) =>
      success(DEFAULT_SERVER_SETTINGS),
    );
    const share = vi.fn(async (_request: unknown) => {
      throw new Error("No follower serves server.shareSettings.");
    });
    const now = DateTime.makeUnsafe("2026-11-11T12:00:00.000Z");
    await persistSharedSettingsWrites(
      plan(
        [oldMac, oldPc, cpc],
        { snoozeLimitedThreads: true, worktreesDirectory: "/work" },
        oldMac,
      ),
      { update, share },
      { now: () => now },
    );
    const stamp = { updatedAt: "2026-11-11T12:00:00.000Z", origin: oldMac.environmentId };
    expect(share).not.toHaveBeenCalled();
    expect(update.mock.calls.map(([request]) => request)).toEqual([
      {
        environmentId: oldMac.environmentId,
        input: { patch: { worktreesDirectory: "/work", snoozeLimitedThreads: true }, share: stamp },
      },
      {
        environmentId: oldPc.environmentId,
        input: { patch: { worktreesDirectory: "/work", snoozeLimitedThreads: true }, share: stamp },
      },
      { environmentId: cpc.environmentId, input: { patch: { worktreesDirectory: "/work" } } },
    ]);
  });

  it("sends a seed only for a server to stamp older than any version", async () => {
    const patch = { deviceSettingsProfile: { a: 1 } };
    const update = vi.fn(async (_request: unknown) => success(DEFAULT_SERVER_SETTINGS));
    const share = vi.fn(async (_request: unknown) =>
      success({ settings: DEFAULT_SERVER_SETTINGS, share: stamped }),
    );
    await persistSharedSettingsWrites(plan([mac], patch, mac), { update, share }, { seed: true });
    expect(share.mock.calls).toEqual([
      [{ environmentId: mac.environmentId, input: { patch, seed: true } }],
    ]);
    // Stamped here, two devices' seeds would carry one stamp, and followers keep whichever came first.
    const outcomes = await persistSharedSettingsWrites(
      plan([oldMac, oldPc], patch, oldMac),
      { update, share },
      { seed: true },
    );
    expect(update).not.toHaveBeenCalled();
    expect(settleSharedSettingsWrite(outcomes, 0)).toEqual({ _tag: "notSaved" });
  });

  it("says when the first follower kept a newer value of a shared setting than the one sent", async () => {
    const held: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, deviceSettingsProfile: { a: 1 } };
    const update = vi.fn(async (_request: { environmentId: EnvironmentId }) => success(held));
    const outcomes = await persistSharedSettingsWrites(
      plan([mac, pc], { deviceSettingsProfile: { a: 2 } }, mac),
      {
        update,
        share: async () => success({ settings: held, share: { ...stamped, values: [] } }),
      },
    );
    expect(settleSharedSettingsWrite(outcomes, 0)).toEqual({
      _tag: "superseded",
      keys: ["deviceSettingsProfile"],
      settings: held,
    });
  });

  it("counts a write as saved only when every machine saved it and none refused it", async () => {
    const saved = (settings: ServerSettings) =>
      persistSharedSettingsWrites(plan([mac, pc], { deviceSettingsProfile: { a: 2 } }, mac), {
        update: async () => success(settings),
        share: async () =>
          success({
            settings,
            share: { ...stamped, values: [{ key: "deviceSettingsProfile", value: { a: 2 } }] },
          }),
      });
    const outcomes = await saved(DEFAULT_SERVER_SETTINGS);
    expect(settleSharedSettingsWrite(outcomes, 0)).toEqual({ _tag: "saved" });
    expect(settleSharedSettingsWrite(outcomes, 1)).toEqual({ _tag: "notSaved" });
    // A reconnect interrupts a request without an error to show; it still saved nothing.
    const interrupted = outcomes.map((outcome, index) =>
      index === 1
        ? { ...outcome, result: { _tag: "Failure" as const, cause: Cause.interrupt() } }
        : outcome,
    );
    expect(settleSharedSettingsWrite(interrupted, 0)).toEqual({ _tag: "notSaved" });
  });

  it("fails the other followers, and only them, when the first one cannot save", async () => {
    const update = vi.fn(async (_request: { environmentId: EnvironmentId }) =>
      success(DEFAULT_SERVER_SETTINGS),
    );
    const outcomes = await persistSharedSettingsWrites(
      plan([mac, pc, cpc], { snoozeLimitedThreads: true, worktreesDirectory: "/work" }, mac),
      {
        update,
        share: async () => {
          throw new Error("The connection dropped.");
        },
      },
    );
    expect(update.mock.calls.map(([request]) => request.environmentId)).toEqual([
      cpc.environmentId,
    ]);
    expect(
      outcomes.map(({ write, result }) =>
        result._tag === "Success"
          ? [write.label, "saved"]
          : [write.label, String(Cause.squash(result.cause))],
      ),
    ).toEqual([
      ["Mac", "Error: The connection dropped."],
      [
        "PC",
        "SharedSettingsNotSavedError: Mac could not save this change first, so it was not sent here.",
      ],
      ["CPC", "saved"],
    ]);
  });
});
