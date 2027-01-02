import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { ProjectId, RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderFunding } from "@t3tools/contracts/model";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  AutoAccountCheckOfflineError,
  AutoStartAccountUnanswered,
} from "@t3tools/provider-core/server/failure";
import { AUTO_ACCOUNT_USAGE_LIMITED_FAILURE_CODE } from "@t3tools/shared/usageLimits";
import { verifyInitializedAutoRoute } from "./autoQuotaRetry.ts";
import { NetworkProbe } from "./NetworkProbe.ts";
import type { RecordedUsageLimit } from "./ProjectionStore.ts";
import { describe, expect, it } from "vite-plus/test";
import {
  autoQuotaAccountBinding,
  autoQuotaCapacities,
  manualQuotaBinding,
  earliestAutoQuotaRecovery,
} from "./autoQuotaCapacity.ts";

const nowMs = Date.parse("2026-11-03T12:00:00Z");
const minutes = (count: number) => count * 60_000;
const at = (offset: number) => DateTime.formatIso(DateTime.makeUnsafe(nowMs + minutes(offset)));
const projectId = ProjectId.make("project:auto-capacity");
const neverAnswered = () => Effect.fail(new AutoStartAccountUnanswered());

function pool(
  id: string,
  usedPercent: number,
  reset?: number,
  scope?: ServerProviderUsageWindow["scope"],
): ServerProviderUsageWindow {
  return {
    id,
    kind: "other",
    label: id,
    usedPercent,
    ...(reset === undefined ? {} : { resetsAt: at(reset) }),
    ...(scope === undefined ? {} : { scope }),
  };
}

function provider(
  driver: string,
  id: string,
  windows: readonly ServerProviderUsageWindow[] = [],
): ServerProvider {
  return {
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(id),
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    checkedAt: at(0),
    auth: { status: "authenticated", funding: "included" },
    models: ["alpha", "beta", "gamma"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: at(-1), accountKey: id, windows },
  };
}

const context = (providers: ServerProvider[], model = "alpha") => ({
  projectId,
  providers,
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      providers.map((provider) => [
        provider.instanceId,
        { driver: provider.driver, enabled: true },
      ]),
    ),
  },
  nowMs,
  selections: providers.map(({ instanceId }) => ({ instanceId, model })),
  executableInstanceIds: new Set(providers.map(({ instanceId }) => instanceId)),
  recordedLimits: new Map(),
});

describe("autoQuotaCapacities", () => {
  it("binds manual calibration to the login generation, selected profile and attempt", () => {
    const account = provider("claudeAgent", "one", [pool("weekly", 40)]);
    const { settings, selections } = context([account]);
    const selection = selections[0]!;
    const bind = (
      generation: string,
      current = account,
      model = selection.model,
      attempt = "first",
    ) =>
      manualQuotaBinding(
        current,
        {
          ...settings,
          providerInstances: {
            [account.instanceId]: {
              driver: account.driver,
              enabled: true,
              config: { loginGeneration: { id: generation, binding: "home" } },
            },
          },
        },
        { ...selection, model },
        RunAttemptId.make(attempt),
      );
    const first = bind("a");
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(bind("b")).not.toBe(first);
    expect(bind("a", account, "beta")).not.toBe(first);
    expect(bind("a", account, selection.model, "retry")).not.toBe(first);
    expect(
      bind("a", { ...account, usageLimits: { ...account.usageLimits!, accountKey: "two" } }),
    ).not.toBe(first);
    expect(bind("a", { ...account, usageLimits: { checkedAt: at(0), windows: [] } })).toBeNull();
    expect(bind("a", provider("claudeAgent", "different"))).toBeNull();
    const workspace = provider("codex", "one");
    expect(
      manualQuotaBinding(
        workspace,
        context([workspace]).settings,
        selection,
        RunAttemptId.make("first"),
      ),
    ).toBeNull();
    const configured = {
      ...settings,
      providerInstances: {
        [account.instanceId]: { driver: account.driver },
      },
    };
    const attempt = RunAttemptId.make("options");
    const options = [
      { id: "effort", value: "high" },
      { id: "tier", value: "fast" },
    ];
    const withOptions = manualQuotaBinding(account, configured, { ...selection, options }, attempt);
    expect(withOptions).toMatch(/^[a-f0-9]{64}$/);
    expect(
      manualQuotaBinding(
        account,
        configured,
        { ...selection, options: options.toReversed() },
        attempt,
      ),
    ).toBe(withOptions);
    expect(manualQuotaBinding(account, configured, selection, attempt)).not.toBe(withOptions);
    expect(bind("a")).toBe(first);
  });

  it("measures only complete stream inventories and keeps separate setup logins distinct", () => {
    const streamed = (id: string, fingerprint: string, omitSession = false) => ({
      ...provider("claudeAgent", id),
      expectedRateWindows: ["five_hour", "seven_day"],
      usageLimits: {
        checkedAt: at(-1),
        streamOnly: true as const,
        credentialFingerprint: "provisional:" + fingerprint,
        windows: [
          { ...pool("five_hour", 45, 90, "account"), kind: "session" as const, observedAt: at(-1) },
          {
            ...pool("seven_day", 55, 3000, "account"),
            kind: "weekly" as const,
            observedAt: at(-18),
          },
        ].slice(omitSession ? 1 : 0),
      },
    });
    const a = streamed("a", "first");
    const b = streamed("b", "second");
    const accounts = autoQuotaCapacities(context([a, b]));
    expect(accounts).toHaveLength(2);
    expect(accounts[0]?.key).toBeTruthy();
    expect(accounts[0]?.key).not.toBe(accounts[1]?.key);
    expect(accounts.map((account) => account.routes[0]?.inventory)).toEqual([
      "measured",
      "measured",
    ]);
    const [partial] = autoQuotaCapacities(context([streamed("c", "third", true)]));
    expect(partial?.routes[0]?.inventory).toBe("partial");
    const [aliases] = autoQuotaCapacities(context([a, streamed("alias", "first")]));
    expect(aliases?.routes.map((route) => route.inventory)).toEqual(["measured", "measured"]);
    const [unverified] = autoQuotaCapacities(context([{ ...a, expectedRateWindows: [] }]));
    expect(unverified?.routes[0]?.inventory).toBe("partial");
    const [scoped] = autoQuotaCapacities(
      context([
        {
          ...a,
          usageLimits: {
            ...a.usageLimits,
            windows: [
              a.usageLimits.windows[0]!,
              { ...a.usageLimits.windows[1]!, scope: { models: ["alpha"] } },
            ],
          },
        },
      ]),
    );
    expect(scoped?.routes[0]?.inventory).toBe("partial");
    const [failed] = autoQuotaCapacities(
      context([
        {
          ...a,
          usageLimits: { ...a.usageLimits, unavailable: { reason: "probeFailed" } },
        },
      ]),
    );
    expect(failed?.routes[0]?.inventory).toBe("partial");
  });
  /** An account Auto chose for a workspace that funds it, and the check of it before the turn. */
  const workspaceFundedStart = () => {
    const original = provider("fourth-driver", "adapter-login");
    const account: ServerProvider = {
      ...original,
      auth: { ...original.auth, fundingScope: "workspace", profileId: "alice" },
    };
    const included = new Map([[account.instanceId, new Map([["beta", "included" as const]])]]);
    const candidates = {
      ...context([account], "beta"),
      mcpSignInsNeeded: new Map(),
      workspaceFundingByModel: included,
    };
    const decision: AutoRouteDecision = {
      version: 1,
      driver: account.driver,
      selection: { instanceId: account.instanceId, model: "beta" },
      entitlement: autoQuotaCapacities(candidates)[0]!.key,
      accountBinding: autoQuotaAccountBinding(account, candidates.settings),
      decidedAt: at(0),
      workClass: "interactive",
      reason: "only_available",
      alternative: null,
      resetsAt: null,
      observedAt: null,
      inventory: "unknown",
    };
    const verify = (
      registry: Parameters<typeof verifyInitializedAutoRoute>[0]["registry"],
      online = true,
      hiddenModels: ReadonlyArray<string> = [],
    ) =>
      verifyInitializedAutoRoute({
        projectId,
        threadId: ThreadId.make("thread:funding"),
        decision,
        cwd: "/selected/worktree",
        registered: new Set([account.instanceId]),
        registry: { observeAutoStartAccount: () => Effect.succeed(account), ...registry },
        accounts: {
          quotaCandidateContext: (request) => {
            expect(request.cwd).toBe("/selected/worktree");
            return Effect.succeed({
              ...candidates,
              settings: {
                ...candidates.settings,
                providerModelPreferences: {
                  [account.instanceId]: { hiddenModels: [...hiddenModels], modelOrder: [] },
                },
              },
            });
          },
        },
      }).pipe(Effect.provideService(NetworkProbe, Effect.succeed(online)));
    return { account, verify };
  };

  effectIt.effect(
    "rechecks the chosen model funding in the initialized workspace and rejects a replaced login or failed live observation",
    () =>
      Effect.gen(function* () {
        const { account, verify } = workspaceFundedStart();
        const evaluate = (fresh: ServerProvider | null, funding: ServerProviderFunding) =>
          verify({
            observeAutoStartAccount: () => Effect.succeed(fresh),
            observeAutoStartFunding: (input) => {
              expect([input.provider.instanceId, input.model, input.cwd]).toEqual([
                account.instanceId,
                "beta",
                "/selected/worktree",
              ]);
              return Effect.succeed(funding);
            },
          }).pipe(Effect.option, Effect.map(Option.isSome));
        expect(yield* evaluate(account, "included")).toBe(true);
        expect(yield* evaluate(account, "metered")).toBe(false);
        expect(
          yield* evaluate({ ...account, auth: { ...account.auth, profileId: "bob" } }, "included"),
        ).toBe(false);
        const { usageLimits: _unidentified, ...withoutLoginEvidence } = account;
        expect(yield* evaluate(withoutLoginEvidence, "included")).toBe(false);
        expect(yield* evaluate(null, "included")).toBe(false);
      }),
  );

  effectIt.effect(
    "refuses a model hidden after Auto chose it without asking the provider about it (AB#22246)",
    () =>
      Effect.gen(function* () {
        const { verify } = workspaceFundedStart();
        const asked: string[] = [];
        const check = (hiddenModels: ReadonlyArray<string>) =>
          verify(
            {
              confirmAutoCredentialOwner: () =>
                Effect.sync(() => {
                  asked.push("owner");
                  return true;
                }),
              observeAutoStartFunding: () =>
                Effect.sync(() => {
                  asked.push("funding");
                  return "included" as const;
                }),
            },
            true,
            hiddenModels,
          );
        const refused = yield* Effect.flip(check(["beta"]));
        expect(refused).toMatchObject({
          _tag: "AutoQuotaFundingUnverified",
          message: expect.stringContaining("hidden in Settings"),
          failure: { class: "validation_error", code: "auto_model_hidden", retryable: true },
        });
        expect(asked).toEqual([]);
        yield* check(["alpha"]);
        expect(asked).toEqual(["owner", "funding"]);
      }),
  );

  // regression: AB#15580 an owner or funding check that never answered was settled as a refusal
  effectIt.effect.each([
    { check: "owner", registry: { confirmAutoCredentialOwner: neverAnswered } },
    { check: "funding", registry: { observeAutoStartFunding: neverAnswered } },
  ])("leaves a start whose $check check never answered to a retry", ({ registry }) =>
    Effect.gen(function* () {
      const { verify } = workspaceFundedStart();
      expect(yield* verify(registry).pipe(Effect.flip)).toBeInstanceOf(AutoStartAccountUnanswered);
      expect(yield* verify(registry, false).pipe(Effect.flip)).toBeInstanceOf(
        AutoAccountCheckOfflineError,
      );
    }),
  );

  // regression: AB#12873 a wake turn on a limited account failed as a setup error, never recovered
  effectIt.effect.each([
    { case: "has room", windows: [pool("session", 10, 90)], usageAllowed: true, limit: null },
    {
      case: "is limited until a measured reset",
      windows: [pool("session", 100, 90)],
      usageAllowed: undefined,
      limit: { class: "usage_limit", retryable: true, resetAt: at(90) },
    },
    {
      case: "is limited with no known end",
      windows: [],
      usageAllowed: false,
      limit: { class: "usage_limit", retryable: true },
    },
  ] as const)("refuses an initialized route whose account $case only as its usage limit", (row) =>
    Effect.gen(function* () {
      const original = provider("custom-a", "limited", row.windows);
      const account: ServerProvider = {
        ...original,
        usageLimits: {
          ...original.usageLimits!,
          ...(row.usageAllowed === undefined ? {} : { usageAllowed: row.usageAllowed }),
        },
      };
      const candidates = { ...context([account]), mcpSignInsNeeded: new Map() };
      const decision: AutoRouteDecision = {
        version: 1,
        driver: account.driver,
        selection: candidates.selections[0]!,
        entitlement: autoQuotaCapacities(candidates)[0]!.key,
        accountBinding: autoQuotaAccountBinding(account, candidates.settings),
        decidedAt: at(-60),
        workClass: "interactive",
        reason: "only_available",
        alternative: null,
        resetsAt: null,
        observedAt: null,
        inventory: "unknown",
      };

      const result = yield* verifyInitializedAutoRoute({
        projectId,
        threadId: ThreadId.make("thread:limited"),
        cwd: "/work",
        decision,
        registered: candidates.executableInstanceIds,
        registry: { observeAutoStartAccount: () => Effect.succeed(account) },
        accounts: { quotaCandidateContext: () => Effect.succeed(candidates) },
      }).pipe(Effect.result);

      expect(
        result._tag === "Failure" && "failure" in result.failure
          ? result.failure.failure
          : result._tag,
      ).toEqual(row.limit === null ? "Success" : expect.objectContaining(row.limit));
    }),
  );

  // A scheduled or delegated turn on the Claude login Auto chose, which is out of Opus quota.
  const limitedClaudeStart = () => {
    const model = "claude-opus-5-5";
    const account: ServerProvider = {
      ...provider("claudeAgent", "claude-test"),
      models: [{ slug: model, name: "Opus", isCustom: false, capabilities: null }],
    };
    const candidates = context([account], model);
    const decision: AutoRouteDecision = {
      version: 1,
      driver: account.driver,
      selection: candidates.selections[0]!,
      entitlement: autoQuotaCapacities(candidates)[0]!.key,
      accountBinding: autoQuotaAccountBinding(account, candidates.settings),
      decidedAt: at(-2),
      workClass: "scheduled",
      reason: "only_available",
      alternative: null,
      resetsAt: null,
      observedAt: null,
      inventory: "unknown",
    };
    const refusalOf = (input: {
      readonly limits?: Partial<NonNullable<ServerProvider["usageLimits"]>>;
      readonly auth?: ServerProvider["auth"];
      readonly recorded?: RecordedUsageLimit;
      readonly onCredits?: true;
      readonly owner?: false;
      readonly online?: false;
    }) => {
      const observed: ServerProvider = {
        ...account,
        auth: input.auth ?? account.auth,
        usageLimits: {
          ...account.usageLimits!,
          ...(input.recorded ? {} : { windows: [pool("seven_day_opus", 100, 60)] }),
          ...input.limits,
        },
      };
      return verifyInitializedAutoRoute({
        projectId,
        threadId: ThreadId.make("thread:background"),
        cwd: "/work",
        decision: { ...decision, ...(input.onCredits ? { onCredits: true } : {}) },
        registered: candidates.executableInstanceIds,
        registry: {
          observeAutoStartAccount: () => Effect.succeed(observed),
          confirmAutoCredentialOwner: () => Effect.succeed(input.owner ?? true),
        },
        accounts: {
          quotaCandidateContext: () =>
            Effect.succeed({
              ...candidates,
              providers: [observed],
              recordedLimits: new Map(
                input.recorded ? [[account.instanceId, [input.recorded]]] : [],
              ),
              mcpSignInsNeeded: new Map(),
            }),
        },
      }).pipe(
        Effect.flip,
        Effect.provideService(NetworkProbe, Effect.succeed(input.online ?? true)),
      );
    };
    return { refusalOf };
  };

  // regression: AB#13833 a background turn's limit lost its model and took a guessed end as a reset
  effectIt.effect.each([
    {
      case: "a model window with a reset",
      input: {},
      names: { modelScope: "opus", resetAt: at(60) },
    },
    {
      case: "a model window with no reset",
      input: { limits: { windows: [pool("seven_day_opus", 100)] } },
      names: { modelScope: "opus" },
    },
    {
      case: "a model window with an unreadable reset",
      input: { limits: { windows: [{ ...pool("seven_day_opus", 100), resetsAt: "soon" }] } },
      names: { modelScope: "opus" },
    },
    {
      case: "an account window",
      input: { limits: { windows: [pool("five_hour", 100, 60)] } },
      names: { resetAt: at(60) },
    },
    { case: "a closed allowance", input: { limits: { usageAllowed: false } }, names: {} },
    ...[true, false].map((authRefreshFailure) => ({
      case: `a closed allowance with a scoped window and a ${authRefreshFailure ? "login cooldown" : "guessed hold"}`,
      input: {
        limits: { usageAllowed: false, windows: [pool("seven_day_opus", 100, 4_320)] },
        recorded: {
          refusedAt: at(-1),
          resetAt: null,
          ...(authRefreshFailure ? { authRefreshFailure: true as const } : {}),
        },
      },
      names: {},
    })),
    {
      case: "a refusal another chat recorded",
      input: { recorded: { refusedAt: at(-1), resetAt: at(45), modelScope: "opus" } },
      names: { modelScope: "opus", resetAt: at(45) },
    },
    {
      case: "a recorded refusal with no reset",
      input: { recorded: { refusedAt: at(-1), resetAt: null, modelScope: "opus" } },
      names: { modelScope: "opus" },
    },
  ] as const)("stops a background start on $case with only what is known about it", (row) =>
    Effect.gen(function* () {
      const refused = yield* limitedClaudeStart().refusalOf(row.input);

      expect("failure" in refused ? refused.failure : refused).toEqual({
        class: "usage_limit",
        message: "The account Auto chose for this chat has reached its usage limit.",
        code: AUTO_ACCOUNT_USAGE_LIMITED_FAILURE_CODE,
        retryable: true,
        ...row.names,
      });
    }),
  );

  effectIt.effect.each([
    {
      case: "its funding is unknown",
      input: { auth: { status: "authenticated", funding: "unknown" } },
    },
    {
      case: "its funding is metered",
      input: { auth: { status: "authenticated", funding: "metered" } },
    },
    { case: "its funding is missing", input: { auth: { status: "authenticated" } } },
    { case: "another login answered", input: { limits: { credentialFingerprint: "other" } } },
    { case: "its login has another owner", input: { owner: false } },
    { case: "the turn was routed to credits", input: { onCredits: true } },
  ] as const)("does not call a limited account limited while $case", (row) =>
    Effect.gen(function* () {
      const refused = yield* limitedClaudeStart().refusalOf(row.input);

      expect(refused).toMatchObject({ _tag: "AutoQuotaFundingUnverified" });
      expect(refused).not.toHaveProperty("failure");
    }),
  );

  effectIt.effect.each([
    { network: "online", online: undefined, expected: AutoStartAccountUnanswered },
    { network: "offline", online: false, expected: AutoAccountCheckOfflineError },
  ] as const)("leaves a start to a retry after a failed login renewal while $network", (row) =>
    Effect.gen(function* () {
      const refused = yield* limitedClaudeStart().refusalOf({
        recorded: { refusedAt: at(-1), resetAt: null, authRefreshFailure: true },
        ...(row.online === undefined ? {} : { online: row.online }),
      });

      expect(refused).toBeInstanceOf(row.expected);
    }),
  );

  effectIt.effect.each([
    {
      check: "found no account",
      answer: () => Effect.succeed(null),
      online: "AutoQuotaFundingUnverified",
    },
    // regression: AB#12873 a check that never answered was settled as a refusal
    {
      check: "never answered",
      answer: neverAnswered,
      online: "AutoStartAccountUnanswered",
    },
  ] as const)(
    "defers an Auto account whose check $check while offline and fails it online as $online (AB#13127)",
    (row) =>
      Effect.gen(function* () {
        const account = provider("claudeAgent", "claudeAgent_school");
        const decision: AutoRouteDecision = {
          version: 1,
          driver: account.driver,
          selection: { instanceId: account.instanceId, model: "alpha" },
          entitlement: null,
          decidedAt: at(0),
          workClass: "scheduled",
          reason: "only_available",
          alternative: null,
          resetsAt: null,
          observedAt: null,
          inventory: "unknown",
        };
        const verify = (online: boolean) =>
          verifyInitializedAutoRoute({
            projectId,
            threadId: ThreadId.make("thread:auto-offline"),
            decision,
            cwd: "/work",
            registered: new Set([account.instanceId]),
            registry: { observeAutoStartAccount: row.answer },
            accounts: {
              quotaCandidateContext: () => Effect.die("an unchecked account is not routed"),
            },
          }).pipe(Effect.flip, Effect.provideService(NetworkProbe, Effect.succeed(online)));
        const offline = yield* verify(false);
        expect(offline).toBeInstanceOf(AutoAccountCheckOfflineError);
        expect(offline).toMatchObject({ instanceId: account.instanceId });
        expect((yield* verify(true))._tag).toBe(row.online);
      }),
  );

  const a = "a".repeat(64);
  const b = "b".repeat(64);
  /** A row of a Google login, unnamed while Google has not said whose credential it is. */
  const owner = (fingerprint: string, accountKey?: string): ServerProvider => {
    const original = provider("antigravity", "google");
    return {
      ...original,
      auth: { ...original.auth, type: "oauth-personal" },
      usageLimits: {
        checkedAt: at(0),
        windows: [],
        credentialFingerprint: fingerprint,
        ...(accountKey ? { accountKey } : {}),
      },
    };
  };
  /** Checks a decision made for `saved` against the account a turn observes as `observed`. */
  const verifySavedLogin = (
    saved: ServerProvider,
    observed: ServerProvider,
    confirmAutoCredentialOwner?: Parameters<
      typeof verifyInitializedAutoRoute
    >[0]["registry"]["confirmAutoCredentialOwner"],
    bound = false,
    online = true,
  ) => {
    const candidates = { ...context([observed]), mcpSignInsNeeded: new Map() };
    const decision: AutoRouteDecision = {
      version: 1,
      driver: saved.driver,
      selection: candidates.selections[0]!,
      entitlement: autoQuotaCapacities(context([saved]))[0]!.key,
      ...(bound ? { accountBinding: autoQuotaAccountBinding(saved, candidates.settings) } : {}),
      decidedAt: at(-60),
      workClass: "interactive",
      reason: "only_available",
      alternative: null,
      resetsAt: null,
      observedAt: null,
      inventory: "unknown",
    };
    return verifyInitializedAutoRoute({
      projectId,
      threadId: ThreadId.make("saved-thread"),
      cwd: "/work",
      decision,
      registered: candidates.executableInstanceIds,
      registry: {
        observeAutoStartAccount: () => Effect.succeed(observed),
        ...(confirmAutoCredentialOwner === undefined ? {} : { confirmAutoCredentialOwner }),
      },
      accounts: { quotaCandidateContext: () => Effect.succeed(candidates) },
    }).pipe(Effect.provideService(NetworkProbe, Effect.succeed(online)));
  };

  // regression: AB#15580 a lookup that timed out left the account unnamed, and the turn ended as if
  // another login had replaced it
  effectIt.effect.each([
    { check: "confirmed the credential", confirm: () => Effect.succeed(true) },
    { check: "is not offered", confirm: undefined },
    { check: "never answered", confirm: neverAnswered },
  ])("leaves a start whose account has no name yet to a retry: owner check $check", (row) =>
    Effect.gen(function* () {
      const check = (online: boolean) =>
        verifySavedLogin(owner(a, "google-account"), owner(b), row.confirm, true, online).pipe(
          Effect.flip,
        );
      expect(yield* check(true)).toBeInstanceOf(AutoStartAccountUnanswered);
      expect(yield* check(false)).toBeInstanceOf(AutoAccountCheckOfflineError);
    }),
  );

  const unsupported = (account: ServerProvider): ServerProvider => ({
    ...account,
    usageLimits: { ...account.usageLimits!, unavailable: { reason: "unsupported" } },
  });

  // regression: AB#15580 Antigravity limits it does not offer, or had not read yet, ended the turn
  effectIt.effect.each([
    { limits: "unsupported", observed: unsupported(owner(b)), confirm: () => Effect.succeed(true) },
    {
      limits: "not read yet",
      observed: { ...owner(b), usageLimits: undefined },
      confirm: undefined,
    },
  ])("leaves a start on an unnamed account whose limits are $limits to a retry", (row) =>
    Effect.gen(function* () {
      const failure = yield* verifySavedLogin(
        owner(a, "google-account"),
        row.observed,
        row.confirm,
        true,
      ).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(AutoStartAccountUnanswered);
      expect(failure.message).toContain("credential_owner");
    }),
  );

  effectIt.effect("refuses an account that differs from the chosen one and will not be named", () =>
    Effect.gen(function* () {
      const chosen = owner(a, "google-account");
      const setupToken = {
        ...owner(b),
        driver: ProviderDriverKind.make("claudeAgent"),
        auth: { ...owner(b).auth, profileId: "oauth-token:0123456789abcdef" },
      };
      const custom = { ...owner(b), driver: ProviderDriverKind.make("custom") };
      const { credentialFingerprint: _none, ...noCredential } = owner(b).usageLimits!;
      const signedOut = unsupported({ ...owner(b), usageLimits: noCredential });
      for (const [saved, observed, isOwner] of [
        [chosen, owner(b, "another-account"), true],
        [chosen, owner(b), false],
        [{ ...chosen, driver: setupToken.driver }, setupToken, true],
        [{ ...chosen, driver: custom.driver }, custom, true],
        [{ ...chosen, driver: custom.driver }, { ...custom, usageLimits: undefined }, true],
        [chosen, signedOut, true],
        [chosen, unsupported(owner(b)), false],
      ] as const) {
        const refusal = yield* verifySavedLogin(
          saved,
          observed,
          () => Effect.succeed(isOwner),
          true,
        ).pipe(Effect.flip);
        expect(refusal._tag).toBe("AutoQuotaFundingUnverified");
        expect(refusal.message).toContain("Start a new run with Auto");
      }
    }),
  );

  effectIt.effect(
    "recovers a legacy allowance receipt only from its confirmed active credential",
    () =>
      Effect.gen(function* () {
        const verify = (
          saved: ServerProvider,
          observed: ServerProvider,
          active?: string | null,
          bound = false,
        ) =>
          verifySavedLogin(
            saved,
            observed,
            active === undefined
              ? undefined
              : (p) =>
                  Effect.succeed(
                    active === null ? undefined : p.usageLimits?.credentialFingerprint === active,
                  ),
            bound,
          ).pipe(Effect.result);
        expect((yield* verify(owner(a), owner(a), a))._tag).toBe("Success");
        expect((yield* verify(owner(a), owner(a), a, true))._tag).toBe("Success");
        const other = { ...owner(a), driver: ProviderDriverKind.make("custom") };
        expect((yield* verify(other, other, null, true))._tag).toBe("Success");
        const profileOnly = {
          ...owner(a),
          auth: { ...owner(a).auth, profileId: "saved-profile" },
          usageLimits: { checkedAt: at(0), windows: [] },
        };
        for (const refused of [
          verify(owner(a), owner(a), b, true),
          verify(owner(a), owner(b), a, true),
          verify(profileOnly, profileOnly, b, true),
          verify(owner(a), owner(a), b),
          verify(owner(a), owner(b), a),
          verify(owner(a), owner(a)),
          verify(owner(a, "shared-workspace"), owner(b, "shared-workspace"), b),
        ]) {
          const result = yield* refused;
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure")
            expect(result.failure.message).toContain("Start a new run with Auto");
        }
      }),
  );

  it("waits for each required pool on one account and chooses the first executable account that recovers", () => {
    const a = provider("custom-a", "a1", [
      pool("session", 100, 20),
      pool("alpha-week", 100, 240, { models: ["alpha", "beta"] }),
      pool("gamma-only", 100, 5, { models: ["gamma"] }),
      pool("monthly-bill", 100, 1000, "spending-cap"),
    ]);
    const b = provider("custom-a", "a2", [pool("session", 100, 40)]);
    const input = context([a, b]);
    const accounts = autoQuotaCapacities(input);
    expect(accounts[0]?.routes[0]).toMatchObject({
      recovery: { kind: "measured", atMs: nowMs + minutes(240), waitMs: minutes(240) },
      inventory: "measured",
      windows: [
        { id: "session", remainingPercent: 0, resetsAt: at(20), timeToResetMs: minutes(20) },
        { id: "alpha-week", remainingPercent: 0, resetsAt: at(240), timeToResetMs: minutes(240) },
      ],
    });
    expect(earliestAutoQuotaRecovery(accounts)).toEqual({
      kind: "measured",
      atMs: nowMs + minutes(40),
      waitMs: minutes(40),
      selection: { instanceId: b.instanceId, model: "alpha" },
    });
    expect(earliestAutoQuotaRecovery(autoQuotaCapacities(context([a], "gamma")))).toMatchObject({
      atMs: nowMs + minutes(20),
    });
    const untilLater = new Map([
      [a.instanceId, [{ refusedAt: at(-1), resetAt: at(310), modelScope: "alpha" }]],
    ]);
    expect(
      earliestAutoQuotaRecovery(
        autoQuotaCapacities({ ...context([a]), recordedLimits: untilLater }),
      ),
    ).toMatchObject({ atMs: nowMs + minutes(310) });
  });

  it("separates a provider timestamp, a refusal retry estimate, a stale reading and an unknown recovery", () => {
    const partial = provider("custom-a", "a", [
      { ...pool("old", 19, 5), observedAt: at(-15) },
      pool("current", 5.5),
      pool("just-reset", 100, -1),
      pool("elsewhere", 100, 100, { models: ["beta"] }),
    ]);
    const refused = provider("custom-b", "b");
    const unreported = provider("custom-c", "c", [
      pool("alpha-only", 100, 40, { models: ["alpha"] }),
    ]);
    const denied: ServerProvider = {
      ...unreported,
      usageLimits: { ...unreported.usageLimits!, usageAllowed: false },
    };
    const unmetered = provider("custom-d", "d");
    const { usageLimits: _limits, ...withoutMeter } = unmetered;
    const paid: ServerProvider = {
      ...provider("custom-e", "e"),
      auth: { status: "authenticated", funding: "metered" },
    };
    const claudeScoped = provider("claudeAgent", "claude-scoped", [
      pool("alpha-only", 100, 40, { models: ["alpha"] }),
    ]);
    const claudeDenied: ServerProvider = {
      ...claudeScoped,
      usageLimits: { ...claudeScoped.usageLimits!, usageAllowed: false },
    };
    const claudeBlocked = provider("claudeAgent", "claude-blocked");
    const claudeRefused: ServerProvider = {
      ...claudeBlocked,
      usageLimits: { ...claudeBlocked.usageLimits!, usageAllowed: false },
    };
    const lapsedCredit: ServerProvider = {
      ...provider("claudeAgent", "claude-api"),
      billingKind: "payPerUse",
      payPerUse: {
        linkedPlanInstanceId: ProviderInstanceId.make("claude-plan"),
        grantUsd: 50,
        meteringStartedAt: at(-90_000),
        unpricedUsage: false,
        cycleStart: at(-90_000),
        cycleEnd: at(-60),
        estimatedRemainingUsd: 0,
        balanceState: "exhausted",
        checkedAt: at(-1),
        spendSource: "metered",
        spendUsd: null,
      },
    };
    const input = context([
      partial,
      refused,
      denied,
      withoutMeter,
      paid,
      claudeDenied,
      claudeRefused,
      lapsedCredit,
    ]);
    const accounts = autoQuotaCapacities({
      ...input,
      recordedLimits: new Map([[refused.instanceId, [{ refusedAt: at(0), resetAt: null }]]]),
    });
    expect(accounts.map((account) => account.driver)).toEqual([
      "custom-a",
      "custom-b",
      "custom-c",
      "custom-d",
      "claudeAgent",
      "claudeAgent",
    ]);
    // Pay-per-use API-credit accounts are metered and never enter Auto quota capacities.
    expect(
      accounts.flatMap((account) => account.routes.map((route) => route.selection.instanceId)),
    ).not.toContain(lapsedCredit.instanceId);
    // A refusal with no known end is unknown, not a recovery at a scoped reset or never.
    expect(accounts.slice(4).map((account) => account.routes[0]?.recovery)).toEqual([
      { kind: "unknown" },
      { kind: "unknown" },
    ]);
    expect(accounts[0]?.routes[0]).toMatchObject({
      inventory: "partial",
      recovery: { kind: "ready" },
      windows: [
        { id: "old", evidence: "unknown", remainingPercent: null },
        {
          id: "current",
          evidence: "measured",
          remainingPercent: 94.5,
          resetsAt: null,
          timeToResetMs: null,
        },
        { id: "just-reset", evidence: "unknown", remainingPercent: null, timeToResetMs: 0 },
      ],
    });
    expect(accounts[1]?.routes[0]?.recovery).toEqual({
      kind: "estimated",
      atMs: nowMs + minutes(300),
      waitMs: minutes(300),
    });
    expect(accounts[2]?.routes[0]?.recovery).toEqual({ kind: "unknown" });
    expect(accounts[3]?.routes[0]).toMatchObject({
      inventory: "unknown",
      windows: [],
      recovery: { kind: "ready" },
    });
  });

  it("keeps a single entitlement and its refusals across executable aliases and excludes observation-only reports", () => {
    const first = provider("custom-a", "a", [pool("pool", 40, 30)]);
    const alias = { ...first, instanceId: ProviderInstanceId.make("alias") };
    const report = provider("custom-a", "hub-only", [pool("pool", 0, 1)]);
    const input = {
      ...context([first, alias, report]),
      executableInstanceIds: new Set([first.instanceId, alias.instanceId]),
      recordedLimits: new Map([[first.instanceId, [{ refusedAt: at(-1), resetAt: at(40) }]]]),
    };
    const accounts = autoQuotaCapacities(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.routes.map(({ selection }) => selection.instanceId)).toEqual([
      first.instanceId,
      alias.instanceId,
    ]);
    expect(accounts[0]?.routes.every(({ recovery }) => recovery.kind === "measured")).toBe(true);
    expect(earliestAutoQuotaRecovery(accounts)).toMatchObject({ atMs: nowMs + minutes(40) });

    const hiddenOnFirst = autoQuotaCapacities({
      ...input,
      settings: {
        ...input.settings,
        providerModelPreferences: {
          [first.instanceId]: { hiddenModels: ["alpha"], modelOrder: [] },
        },
      },
    });
    expect(hiddenOnFirst.flatMap(({ routes }) => routes)).toMatchObject([
      {
        selection: { instanceId: alias.instanceId },
        recovery: { kind: "measured", atMs: nowMs + minutes(40) },
      },
    ]);
  });

  it.each([false, true])(
    "keeps an unverified alias from changing a workspace allowance (%s)",
    (allowed) => {
      const base = provider("custom", "known");
      const known: ServerProvider = {
        ...base,
        auth: { ...base.auth, email: "same@example.test", workspaceId: "known-workspace" },
        usageLimits: {
          ...base.usageLimits!,
          checkedAt: at(-32),
          plan: "subscription",
          usageAllowed: allowed,
        },
      };
      const ambiguous: ServerProvider = {
        ...base,
        instanceId: ProviderInstanceId.make("other"),
        auth: { status: "authenticated", email: "same@example.test", funding: "metered" },
        usageLimits: { checkedAt: at(-21), usageAllowed: !allowed, plan: "metered", windows: [] },
      };
      const own = autoQuotaCapacities(context([known]))[0]!;
      const otherPlan: ServerProvider = {
        ...ambiguous,
        auth: { ...ambiguous.auth, workspaceId: known.auth.workspaceId },
        usageLimits: { ...ambiguous.usageLimits!, accountKey: known.usageLimits!.accountKey },
      };
      const meteredModel: ServerProvider = {
        ...otherPlan,
        auth: known.auth,
        models: known.models.map((model) => ({ ...model, funding: "metered" })),
        usageLimits: { ...otherPlan.usageLimits!, plan: known.usageLimits!.plan },
      };
      for (const peer of [ambiguous, otherPlan, meteredModel]) {
        const [shared] = autoQuotaCapacities(context([known, peer]));
        expect(shared?.key).toBe(own.key);
        expect(shared?.routes).toEqual(own.routes);
      }
      const includedUnknown: ServerProvider = {
        ...ambiguous,
        auth: { ...ambiguous.auth, funding: "included" },
        usageLimits: { ...ambiguous.usageLimits!, plan: known.usageLimits!.plan },
      };
      const separate = autoQuotaCapacities(context([known, includedUnknown]));
      expect(separate.find((p) => p.key === own.key)?.routes).toEqual(own.routes);
      expect(separate.find((p) => p.key === null)?.routes[0]?.selection.instanceId).toBe(
        includedUnknown.instanceId,
      );
    },
  );

  it("keeps accounts fragmented when neither account alone has room across every required pool", () => {
    const a = provider("custom-a", "a", [pool("short", 0, 20), pool("long", 100, 240)]);
    const b = provider("custom-a", "b", [pool("short", 100, 20), pool("long", 0, 240)]);
    const accounts = autoQuotaCapacities(context([a, b]));
    expect(accounts).toHaveLength(2);
    expect(earliestAutoQuotaRecovery(accounts)).toEqual({
      kind: "measured",
      atMs: nowMs + minutes(20),
      waitMs: minutes(20),
      selection: { instanceId: b.instanceId, model: "alpha" },
    });
  });

  it.each([72, 24])(
    "bounds the measured API window by the earlier grant or key expiry (%i hours)",
    (hours) => {
      const billingConfirmedUntil = at(hours * 60);
      const cycleEnd = at(72 * 60);
      const consolidated: ServerProvider = {
        ...provider("claudeAgent", "claude-work", [pool("weekly", 100, 120 * 60)]),
        usageLimits: {
          checkedAt: at(-1),
          usageAllowed: false,
          windows: [pool("weekly", 100, 120 * 60)],
        },
        payPerUse: {
          linkedPlanInstanceId: ProviderInstanceId.make("claude-work"),
          grantUsd: 200,
          meteringStartedAt: at(-24 * 60),
          unpricedUsage: false,
          cycleStart: at(-24 * 60),
          cycleEnd,
          billingConfirmedUntil,
          estimatedRemainingUsd: 160,
          balanceState: "available",
          checkedAt: at(-1),
          spendSource: "metered",
          spendUsd: 20,
          enabled: true,
        },
      };
      const [account] = autoQuotaCapacities(context([consolidated]));
      expect(account?.routes[0]).toMatchObject({
        recovery: { kind: "ready" },
        onCredits: false,
        inventory: "measured",
        windows: [
          {
            id: "api_credit",
            evidence: "measured",
            remainingPercent: 80,
            resetsAt: billingConfirmedUntil,
            timeToResetMs: minutes(hours * 60),
            windowDurationMins: (24 + hours) * 60,
          },
        ],
      });
    },
  );
});
