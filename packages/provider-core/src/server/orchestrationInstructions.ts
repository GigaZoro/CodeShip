// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pure synchronous hashing derives pin keys inside adapter option builders.
import * as NodeCrypto from "node:crypto";

import {
  PROVIDER_DISPLAY_NAMES,
  REASONING_EFFORT_OPTION_IDS,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@t3tools/contracts/model";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import { supportsAutoCoordinator } from "@t3tools/shared/serverSettings";
import { CLAUDE_MODEL_FAMILIES } from "@t3tools/shared/usageLimits";

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const T3_CODE_ORCHESTRATION_SECTIONS: ReadonlyArray<string> = [
  `## T3.CodeShip orchestration

Ordinary coding tasks need no T3 tools.

- Subagents: use your native tool when the child uses your provider and an offered model at inherited settings (Claude \`Agent\` with \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider, requested settings, worktrees (\`isolation:"worktree"\`) or when named. A native type on another provider's model counts too. Background agent: \`delegate_task\`, never a background \`Agent\`. Workflow only when asked.
- Call \`orchestrator_capabilities\` before each thread's first \`delegate_task\`. Repeat only on error or user-named provider change. Settings: \`target.options\`. Report unavailable models or providers. Never switch unasked or fall back to native tools, Workflow or CLIs. No child checkout in shell or \`task\`. For another local repo, pass \`isolation:"worktree"\` and \`target.projectId\`.
- If \`delegate_task\` offers \`workflowParticipation\`, for a requested multi-round panel pass \`participant\` on every task. First declare its known delegated \`rounds\`, roles and allowed fallbacks. Later pass the first task ID as \`declaredBy\`.
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`t3_thread_send\`. Fix small findings yourself. Asked for fewer or none: \`task_cancel\` extras without replacements.
- Follow a delegate's \`next\`. Never poll (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop replaced or unneeded runs with \`task_cancel\`, never \`t3_thread_interrupt\` on a \`childThreadId\`.
- Children and subagents delegate only if their task asks.`,
  `- \`t3_thread_launch\` and \`create_threads\` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\`. Honor a requested base. Otherwise independent work uses the default branch as \`remote/branch\` with \`startFromOrigin:true\`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No \`workspaceStrategy\`: project root, not your worktree.
- Given a thread id, \`t3_thread_read\` it before you answer about it. Asked to settle a thread, this one too: \`t3_thread_organize\`.
- Another machine: \`t3_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to T3 tools.
- Unlinked ("delegate this to my vps"): \`t3_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat. No link tools: say to enable Settings → Labs → Linked environments.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and run \`sudo -S -p '' <cmd> < "$file"\`; the password takes stdin, so give other input as a file argument. Asked only to schedule: \`schedule_task\` without running its prompt.
- T3 tools may load late. Try the name once before you call it absent.`,
  `### Visuals and preview

- Answer data with a trend or comparison with a chart, and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description does not show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send, or use elsewhere: a \`.png\` file and its path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Do not repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`,
  `### Background work you wait on

Run every test suite (unit or integration), build, install, push, deploy, long script or until-loop with \`t3_command_run\`, unless you know it ends within seconds. Your first call to such a command is a \`t3_command_run\` call, never a shell call. Do not run one in your own shell, in the foreground, with a short wait or in the background, even when the shell tool offers its own background mode; a suite's length is unknown until it has run, so do not start it in your shell to find out. It keeps running through a T3.CodeShip restart, and its end wakes you once with the exit code and the last output, so end your turn instead of waiting or polling. \`task_status\` and \`task_cancel\` take its \`taskId\`. Keep native background shells for work you leave running, such as dev servers and watchers.`,
];

// Bump when an instruction change must reach running threads (a security fix, say); it rebuilds every pin.
export const PINNED_INSTRUCTIONS_EPOCH = 1;

/** Stable key for the inputs that legitimately change a thread's pinned instructions. */
export function pinnedSystemInstructionsKey(
  inputs: Readonly<Record<string, string | boolean>>,
  epoch: number = PINNED_INSTRUCTIONS_EPOCH,
): string {
  const canonical = JSON.stringify([
    epoch,
    ...Object.keys(inputs)
      .toSorted()
      .map((name) => [name, inputs[name]]),
  ]);
  return NodeCrypto.createHash("sha256").update(canonical).digest("hex");
}

/** True when `next` must be stored as the thread's new pin. */
export function pinnedSystemInstructionsChanged(
  next: { readonly key: string; readonly text: string },
  stored: { readonly key: string; readonly text: string } | null | undefined,
): boolean {
  return next.key !== stored?.key || next.text !== stored.text;
}

export const T3_CODE_ORCHESTRATION_INSTRUCTIONS = `

${T3_CODE_ORCHESTRATION_SECTIONS.join("\n\n")}
`;

// One per native-subagent coordinator driver: the native subagent tool and how it takes a model.
const AUTO_COORDINATOR_SUBAGENT_TOOLS: ReadonlyMap<string, string> = new Map([
  ["claudeAgent", "Claude `Agent` with `model`"],
  ["codex", "Codex `spawn_agent`"],
  ["antigravity", "Antigravity `invoke_subagent`"],
]);

const AUTO_COORDINATOR_NATIVE_LAUNCH: ReadonlyMap<
  string,
  (nativeClaudeEfforts: ReadonlyArray<string>) => string
> = new Map<string, (nativeClaudeEfforts: ReadonlyArray<string>) => string>([
  [
    "codex",
    () =>
      'Use the fields your tool offers. For an authorized model or effort override, give a standalone brief and set `fork_turns:"none"` (legacy `fork_context:false`). For full history use `"all"` (legacy `true`) and omit overrides. Wait for the child.',
  ],
  [
    "claudeAgent",
    (nativeClaudeEfforts) =>
      nativeClaudeEfforts.length > 0
        ? "Set Agent effort only when the tool offers it and instructions authorize that level. Forks inherit. Honor specialist settings."
        : "Honor specialist settings. Forks inherit.",
  ],
  [
    "antigravity",
    () =>
      "Use `invoke_subagent` for same-provider subagents when offered, or `delegate_task` for cross-provider work and explicit targets. Honor specialist settings.",
  ],
]);

const AUTO_COORDINATOR_DEFAULT_CHOICE: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ["claudeAgent", ["Claude", "Codex"]],
  ["codex", ["Claude", "Codex"]],
]);

const CODEX_SPAWN_EFFORT_PARAMETER = "reasoning_effort";
const MAX_AUTO_COORDINATOR_MODELS = 8;
// Other providers' models listed together, each provider at most MAX_AUTO_COORDINATOR_MODELS.
const MAX_OTHER_PROVIDER_MODELS = 16;
// Codex truncates an entry over 4,000 bytes; this leaves room for the `t3_auto_mode` tags around the brief.
const MAX_AUTO_BRIEF_BYTES = 3_900;
const AUTO_TIER_START =
  "Start workers at standard tier; money, security, concurrency, migration and architecture start deep.";
const AUTO_TIER_ESCALATION =
  "Escalate one tier (`routing.escalateFrom`) only after checks fail twice, a loop guard stop or a review blocker; once the writer stops, pass goal, diff, failing output and blockers, not its transcript.";
const AUTO_MODEL_HINTS = [
  ["opus", "hardest design, subtle bugs, reviews"],
  ["fable", "frontier: the hardest problems"],
  ["sonnet", "features, fixes and tests"],
  ["haiku", "fast and cheap: searches, mechanical edits, test runs"],
  ["astra", "frontier: the most demanding work"],
  ["sol", "coding and everyday work"],
  ["terra", "straightforward work"],
  ["luna", "fast and cheap: easier tasks"],
  ["neon", "frontier: the hardest problems"],
  ["hydrogen", "demanding reasoning and coding"],
  ["carbon", "coding and everyday work"],
  ["argon", "straightforward work"],
  ["flash", "fast and cheap: searches, mechanical edits, test runs"],
] as const;

const autoProviderName = (driver: ProviderDriverKind, fallback?: string) =>
  PROVIDER_DISPLAY_NAMES[driver] ?? fallback ?? driver;

function formatProviderChoice(names: ReadonlyArray<string>): string {
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `either ${names[0]} or ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}`;
}

interface AutoBriefModel {
  readonly slug: string;
  readonly name: string;
  readonly nativeModelFamily?: string | undefined;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly capabilities?:
    | { readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined }
    | null
    | undefined;
}

export interface AutoRosterIssue {
  readonly kind: "duplicate-target" | "unlaunchable";
  readonly slug: string;
  readonly target?: string;
  readonly detail: string;
}

/**
 * Each listed model must resolve to one launch target (`target`: its native alias or slug) that no
 * earlier model already claims. Colliding or unlaunchable models are returned as issues and left
 * out of `launchable`, so a coordinator never picks between two models behind one name.
 */
export function auditAutoRoster<M extends AutoBriefModel>(
  models: ReadonlyArray<M>,
  resolveTarget: (model: M) => string | undefined,
): { readonly launchable: ReadonlyArray<M>; readonly issues: ReadonlyArray<AutoRosterIssue> } {
  const claimed = new Map<string, string>();
  const launchable: M[] = [];
  const issues: AutoRosterIssue[] = [];
  for (const model of models) {
    const target = resolveTarget(model);
    if (target === undefined || target.trim() === "") {
      issues.push({ kind: "unlaunchable", slug: model.slug, detail: "no launchable alias" });
      continue;
    }
    const key = target.toLowerCase();
    const owner = claimed.get(key);
    if (owner !== undefined) {
      issues.push({
        kind: "duplicate-target",
        slug: model.slug,
        target,
        detail: `\`${target}\` already launches ${owner}`,
      });
      continue;
    }
    claimed.set(key, model.slug);
    launchable.push(model);
  }
  return { launchable, issues };
}

/**
 * Everything before this line depends only on the thread's driver, model and worker policy, so a
 * provider's prompt cache keeps hitting it. The roster, quota-driven reviewers and Settings primary
 * follow it; keep new volatile state below, never above.
 */
export const AUTO_BRIEF_ROSTER_MARKER = "Roster (can change between turns):";

/** Codex delivers the brief as an additionalContext entry under this key and wraps it in the same tag. */
export const AUTO_MODE_CONTEXT_KEY = "t3_auto_mode";

/** The tagged form for providers whose brief rides on the prompt. */
export function autoModePromptBlock(brief: string): string {
  return `<${AUTO_MODE_CONTEXT_KEY}>\n${brief}\n</${AUTO_MODE_CONTEXT_KEY}>`;
}

export function activeAutoCoordinatorBlock(
  instructions: string | undefined,
  orchestrationAvailable: boolean,
): string | undefined {
  return orchestrationAvailable && instructions !== undefined
    ? autoModePromptBlock(instructions)
    : undefined;
}

/** A provider's Settings primary, else its Auto profile, on an account with room to run it as a `delegate_task` reviewer. */
interface AutoReviewer {
  readonly providerInstanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<ProviderOptionSelection>;
}

/** The brief's body, without its `t3_auto_mode` tag. */
export function autoCoordinatorInstructions(input: {
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly workerPolicy?: "established" | "task-aware";
  readonly nativeClaudeEfforts?: ReadonlyArray<string>;
  readonly configuredWorkerRoles?: ReadonlyArray<DelegatedTaskRole>;
  readonly quotaPeers?: ReadonlyArray<AutoReviewer & { readonly driver: ProviderDriverKind }>;
  readonly primary: {
    readonly model: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
  } | null;
  /** Another provider's reviewer, absent while no other provider's account can run its primary. */
  readonly otherReviewer?: AutoReviewer;
  /** This provider's reviewer, which takes the independent review while no other provider can. */
  readonly ownReviewer?: AutoReviewer;
  readonly otherProviders?: ReadonlyArray<{
    readonly providerInstanceId: string;
    readonly displayName: string;
    readonly driver: ProviderDriverKind;
    readonly models: ReadonlyArray<AutoBriefModel>;
  }>;
  readonly models: ReadonlyArray<AutoBriefModel>;
  /** True when this coordinator adapter can delegate via T3 MCP tools even without a native subagent tool. */
  readonly canDelegate?: boolean | undefined;
}): string | null {
  if (input.quotaPeers !== undefined) {
    const counts = new Map<ProviderDriverKind, number>();
    const ranked = input.quotaPeers
      .map((peer) => {
        const ordinal = counts.get(peer.driver) ?? 0;
        counts.set(peer.driver, ordinal + 1);
        return { peer, ordinal };
      })
      .sort((a, b) => a.ordinal - b.ordinal);
    const listed = ranked.slice(0, MAX_AUTO_COORDINATOR_MODELS);
    const targets = listed.map(({ peer }) =>
      JSON.stringify({
        providerInstanceId: peer.providerInstanceId,
        model: peer.model,
        ...(peer.options?.length
          ? { options: Object.fromEntries(peer.options.map(({ id, value }) => [id, value])) }
          : {}),
      }),
    );
    const review =
      targets.length === 0
        ? "After implementation, review the diff and request an independent review. No other provider currently has a verified default available. Check orchestrator_capabilities. If the workflow allows, delegate a fresh review on this provider. If no reviewer can run, report that."
        : "After implementation, review the diff and delegate an independent review to a different provider. If a target becomes unavailable, use another eligible provider allowed by the requested workflow.";
    return [
      `Coordinate this Auto turn on ${input.model}. Handle simple requests directly.`,
      "For cross-provider work use delegate_task. Follow the requested roles and independent rounds. Keep any named model, provider or effort. When the role supplies its model and no target was requested, pass the role without a target.",
      "Use orchestrator_capabilities to search for other models and their native options. Wait for the delegated results before using them.",
      AUTO_BRIEF_ROSTER_MARKER,
      ...(targets.length === 0
        ? []
        : [
            `Eligible peer targets, in this driver order: ${listed.map(({ peer }) => peer.driver).join(", ")}.`,
            ...targets,
          ]),
      review,
    ].join("\n");
  }
  const tool = AUTO_COORDINATOR_SUBAGENT_TOOLS.get(input.driver);
  const canCoordinate =
    (tool !== undefined && supportsAutoCoordinator(input.driver)) || input.canDelegate === true;
  if (input.primary === null || !canCoordinate) return null;
  const nativeModel = (model: AutoBriefModel) =>
    input.driver === "claudeAgent"
      ? model.aliases?.find((alias) => CLAUDE_MODEL_FAMILIES.includes(alias))
      : model.slug;
  const modelHint = (model: AutoBriefModel) => {
    const tokens = new Set(
      `${model.slug} ${model.nativeModelFamily ?? ""}`
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean),
    );
    return AUTO_MODEL_HINTS.find(([family]) => tokens.has(family))?.[1];
  };
  const nativeClaudeEfforts = input.nativeClaudeEfforts ?? [];
  const effort = (model: AutoBriefModel, native: boolean) => {
    const descriptor =
      model.capabilities?.optionDescriptors?.find(
        (option) => option.type === "select" && option.role === "reasoning",
      ) ??
      model.capabilities?.optionDescriptors?.find(
        (option) => option.type === "select" && REASONING_EFFORT_OPTION_IDS.includes(option.id),
      );
    if (descriptor?.type !== "select") return null;
    const values = descriptor.options.map((option) => option.id);
    if (native && input.driver === "claudeAgent") {
      const offered = values.filter((value) => nativeClaudeEfforts.includes(value));
      return offered.length === 0 ? null : { id: "effort", values: offered.join(", ") };
    }
    if (native && input.driver === "codex") {
      return { id: CODEX_SPAWN_EFFORT_PARAMETER, values: values.join(", ") };
    }
    return { id: descriptor.id, values: values.join(", ") };
  };
  const nativeEffortKey =
    input.driver === "codex"
      ? CODEX_SPAWN_EFFORT_PARAMETER
      : nativeClaudeEfforts.length > 0
        ? "effort"
        : null;
  const describeModels = (models: ReadonlyArray<AutoBriefModel>, native: boolean) => {
    const efforts = models.map((model) => effort(model, native));
    const keys = efforts.map((value) => (value === null ? "" : `${value.id}: ${value.values}`));
    const counts = new Map<string, number>();
    for (const key of keys) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const commonKey = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
    const common = efforts[keys.indexOf(commonKey)];
    const lines = models.map((model, index) => {
      const hint = modelHint(model);
      const own = efforts[index] ?? null;
      const differs = keys[index] !== commonKey;
      const effortNote = !differs
        ? ""
        : own === null
          ? "; no effort option"
          : own.id === common?.id
            ? `; effort: ${own.values}`
            : `; \`${own.id}\`: ${own.values}`;
      return `  - ${model.name} (\`${native ? nativeModel(model) : model.slug}\`)${hint ? `: ${hint}` : ""}${effortNote}`;
    });
    return { common: common ?? null, lines: lines.join("\n") };
  };
  const nativeModels = auditAutoRoster(input.models, nativeModel).launchable;
  const own = describeModels(nativeModels.slice(0, MAX_AUTO_COORDINATOR_MODELS), true);
  const nativeEffort =
    nativeEffortKey !== null && own.common !== null
      ? `, \`${nativeEffortKey}\` ${own.common.values}`
      : "";
  const sections =
    tool !== undefined
      ? [
          `- ${autoProviderName(input.driver)} native subagents (${tool})${nativeEffort}:\n${own.lines}`,
        ]
      : [];
  const otherProviders = input.otherProviders ?? [];
  // Each provider's distinct models, in its fullest account's catalog order, so a model only a later
  // account has room for (Claude on an Antigravity account whose first sibling is out of that quota)
  // still ranks where the catalog puts it.
  const byDriver = new Map<
    ProviderDriverKind,
    { readonly accounts: typeof otherProviders; readonly slugs: string[] }
  >();
  for (const driver of new Set(otherProviders.map((provider) => provider.driver))) {
    const accounts = otherProviders.filter((provider) => provider.driver === driver);
    const catalog = accounts.reduce((fullest, account) =>
      account.models.length > fullest.models.length ? account : fullest,
    ).models;
    const slugs = [
      ...new Set([...catalog, ...accounts.flatMap((account) => account.models)].map((m) => m.slug)),
    ];
    byDriver.set(driver, { accounts, slugs });
  }
  // Water-filling: the smallest providers take their models first and hand any unused share to the
  // rest, so the shared budget fills before any provider is cut. Reversed first, so on a tie the
  // paired provider, listed first, goes last and takes the remainder. Every eligible provider gets
  // at least one model so a long catalog never crowds out another eligible provider.
  const limits = new Map<ProviderDriverKind, number>();
  let budget = Math.max(MAX_OTHER_PROVIDER_MODELS, byDriver.size);
  [...byDriver]
    .reverse()
    .sort(([, left], [, right]) => left.slugs.length - right.slugs.length)
    .forEach(([driver, { slugs }], index, ordered) => {
      const share = Math.max(1, Math.floor(budget / (ordered.length - index)));
      const limit = Math.min(MAX_AUTO_COORDINATOR_MODELS, slugs.length, share);
      limits.set(driver, limit);
      budget = Math.max(0, budget - limit);
    });
  const baseOmitted = tool !== undefined && nativeModels.length > MAX_AUTO_COORDINATOR_MODELS;
  const buildOtherSections = (driverLimits: ReadonlyMap<ProviderDriverKind, number>) => {
    let sectionOmitted = baseOmitted;
    const built: Array<{ readonly driver: ProviderDriverKind; readonly text: string }> = [];
    for (const [driver, { accounts, slugs }] of byDriver) {
      const chosen = new Set(slugs.slice(0, driverLimits.get(driver) ?? 0));
      sectionOmitted ||= slugs.length > chosen.size;
      // Each chosen model is listed once, on the first account in failover order with room for it.
      const placed = new Set<string>();
      for (const provider of accounts) {
        const models = auditAutoRoster(
          provider.models.filter((model) => chosen.has(model.slug) && !placed.has(model.slug)),
          (model) => model.slug,
        ).launchable;
        if (models.length === 0) continue;
        for (const model of models) placed.add(model.slug);
        const group = describeModels(models, false);
        const target = JSON.stringify({
          providerInstanceId: provider.providerInstanceId,
          model: "<slug>",
          ...(group.common === null ? {} : { options: { [group.common.id]: "<effort>" } }),
        });
        built.push({
          driver,
          text: `- ${autoProviderName(driver, provider.displayName)} via \`delegate_task\`, target \`${target}\`${group.common === null ? "" : `, effort ${group.common.values}`}:\n${group.lines}`,
        });
      }
    }
    return { sections: built, omitted: sectionOmitted };
  };
  const ownPrimary = input.models.find((model) => model.slug === input.primary!.model);
  const primary = `${ownPrimary?.name ?? input.primary.model}${(input.primary.options ?? []).map(({ id, value }) => `, ${id} ${value}`).join("")}`;
  // Both providers review while both can run; with one, the independent review stays on that one.
  const target = (reviewer: AutoReviewer) =>
    `\`${JSON.stringify({ model: reviewer.model, options: Object.fromEntries((reviewer.options ?? []).map(({ id, value }) => [id, value])), providerInstanceId: reviewer.providerInstanceId })}\``;
  const alone = "your own review is the only one: say so in your report.";
  const otherFallback =
    input.ownReviewer === undefined
      ? alone
      : `take the review from your own provider's Settings primary instead, target ${target(input.ownReviewer)}; if neither can run, ${alone}`;
  const review =
    input.otherReviewer !== undefined
      ? ` Also obtain an independent review from another provider: \`delegate_task\` role "review", target ${target(input.otherReviewer)}. Preserve its model and options. If it cannot run, ${otherFallback}`
      : input.ownReviewer !== undefined
        ? ` No other provider can review now, so take the independent review from your own provider's Settings primary: \`delegate_task\` role "review", target ${target(input.ownReviewer)}. Preserve its model and options. If it cannot run, ${alone}`
        : ` No account can run an independent reviewer now, so ${alone}`;
  const reviewNonRecursive =
    input.otherReviewer !== undefined || input.ownReviewer !== undefined
      ? " A review returns its critique once and does not spawn another review."
      : "";
  const nativeLaunch =
    AUTO_COORDINATOR_NATIVE_LAUNCH.get(input.driver)?.(nativeClaudeEfforts) ??
    "Use `delegate_task` for delegated work and independent review. Honor specialist settings.";
  const configuredRoles = input.configuredWorkerRoles?.length
    ? ` For configured roles (${input.configuredWorkerRoles.join(", ")}), use \`delegate_task\` with the role and any explicit choices.`
    : "";
  const recovery =
    input.workerPolicy === "task-aware"
      ? `${AUTO_TIER_START} On failure, correct context, raise effort for reasoning, or retry infrastructure. ${AUTO_TIER_ESCALATION}`
      : `Verify the result. ${AUTO_TIER_START} ${AUTO_TIER_ESCALATION}`;
  const render = (
    kept: ReadonlyArray<{ readonly driver: ProviderDriverKind; readonly text: string }>,
    cut: boolean,
  ) => {
    const listedDrivers = new Set([input.driver, ...kept.map(({ driver }) => driver)]);
    const choiceNames =
      listedDrivers.size <= 1
        ? (AUTO_COORDINATOR_DEFAULT_CHOICE.get(input.driver) ?? [autoProviderName(input.driver)])
        : [...listedDrivers].map((driver) => autoProviderName(driver));
    const choice = formatProviderChoice(choiceNames);
    const workerGuidance =
      input.workerPolicy === "task-aware"
        ? `Honor user and skill pins. Keep tiny or tightly coupled work inline; otherwise choose the best model for each task from the roster below, the cheapest capable one available to the tool. Use low effort for a known edit, medium for a bounded feature and higher for competing causes or interacting invariants, when offered. Check missing evidence first. Include goal, files, prior decisions and checks in the brief.`
        : `Honor user and skill pins. Do tiny requests yourself; otherwise choose the best model for each task from the roster below. Use the cheapest capable model and match effort to complexity when offered (\`low\` for searches, mechanical edits, checks; \`medium\` for ordinary features, fixes, tests; \`high\` only for subtle bugs, architecture, reviews). Keep judgment, subtle bugs and review. Brief workers with the goal, files, prior decisions and checks.`;
    const bodyLines = [...sections, ...kept.map(({ text }) => text)];
    const bodyBlock = bodyLines.length === 0 ? "" : `\n${bodyLines.join("\n")}`;
    return `Auto: coordinate as ${input.models.find((model) => model.slug === input.model)?.name ?? input.model}. ${workerGuidance}${configuredRoles}
- ${nativeLaunch}
- Skip independent review only for trivial, low-risk edits (typos, docs, comments; never auth, data, money, or concurrency changes).
- ${recovery}
${AUTO_BRIEF_ROSTER_MARKER}
- Providers: ${choice}.${bodyBlock}
- For non-trivial code changes, review the diff yourself on your Settings primary, ${primary}.${review}${reviewNonRecursive}${cut ? "\n- More accounts and models: call `orchestrator_capabilities`." : ""}`;
  };
  // The review instructions close the brief, so shrink oversized provider catalogs first (keeping
  // at least one model per eligible provider) before dropping trailing duplicate or extra sections
  // when the brief would pass Codex's 4,000-byte entry limit.
  const activeLimits = new Map(limits);
  let built = buildOtherSections(activeLimits);
  let kept = built.sections;
  let cut = built.omitted;
  let brief = render(kept, cut);
  const byteLength = (value: string) => new TextEncoder().encode(value).length;
  while (byteLength(brief) > MAX_AUTO_BRIEF_BYTES) {
    // Trim the provider with the most listed models first (ties break toward trailing providers).
    let trimDriver: ProviderDriverKind | null = null;
    let maxLimit = 1;
    for (const [driver, limit] of activeLimits) {
      if (limit > maxLimit || (limit === maxLimit && limit > 1)) {
        maxLimit = limit;
        trimDriver = driver;
      }
    }
    if (trimDriver !== null) {
      activeLimits.set(trimDriver, maxLimit - 1);
      built = buildOtherSections(activeLimits);
      kept = built.sections;
      cut = true;
      brief = render(kept, cut);
      continue;
    }
    if (kept.length === 0) break;
    // Prefer dropping a trailing duplicate-driver account before removing a provider's sole entry.
    const driverCounts = new Map<ProviderDriverKind, number>();
    for (const entry of kept) {
      driverCounts.set(entry.driver, (driverCounts.get(entry.driver) ?? 0) + 1);
    }
    let dropIndex = -1;
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      if ((driverCounts.get(kept[i]!.driver) ?? 0) > 1) {
        dropIndex = i;
        break;
      }
    }
    kept =
      dropIndex >= 0
        ? [...kept.slice(0, dropIndex), ...kept.slice(dropIndex + 1)]
        : kept.slice(0, -1);
    cut = true;
    brief = render(kept, cut);
  }
  return brief;
}

export const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## T3.CodeShip browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const T3_CODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## T3.CodeShip devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you already have the device's \`hostId\` and \`id\`.
2. Call \`device_open\` with them as \`hostId\` and \`deviceId\`. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails, tell the user and stop, unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and device \`id\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${T3_CODE_DEVICE_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`,
);

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the T3 tools are absent and \`T3_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`T3_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`T3_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## T3.CodeShip interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until T3.CodeShip supplies a different interaction-mode instruction.`;

const T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## T3.CodeShip interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until T3.CodeShip supplies a different interaction-mode instruction.`;

export interface T3AcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly autoModeInstructions?: string | undefined;
}

/** ACP lacks system/developer fields; inject context on first prompt, restore/compaction, and tool/mode/Auto changes. */
export function t3AcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: T3AcpInstructionState;
  readonly previousState?: T3AcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  const baseUnchanged =
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasT3Mcp === input.state.hasT3Mcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools;
  const autoUnchanged =
    input.previousState?.autoModeInstructions === input.state.autoModeInstructions;
  if (baseUnchanged && autoUnchanged) {
    return input.prompt;
  }
  const autoBlock =
    input.state.autoModeInstructions === undefined
      ? undefined
      : autoModePromptBlock(input.state.autoModeInstructions);
  if (baseUnchanged) {
    return autoBlock === undefined ? input.prompt : `${autoBlock}\n\n${input.prompt}`;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasT3Mcp
      ? [
          T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
          ...(input.state.hasDeviceTools ? [T3_CODE_DEVICE_TOOL_INSTRUCTIONS] : []),
          T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim(),
          T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ];
  const header =
    autoBlock === undefined
      ? `<t3_code_instructions>\n${instructions.join("\n\n")}\n</t3_code_instructions>`
      : `<t3_code_instructions>\n${instructions.join("\n\n")}\n</t3_code_instructions>\n\n${autoBlock}`;
  return `${header}\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

const orchestrationInstructions = (hasDeviceTools: boolean) =>
  hasDeviceTools
    ? `${T3_CODE_ORCHESTRATION_INSTRUCTIONS}\n${T3_CODE_DEVICE_TOOL_INSTRUCTIONS}\n`
    : T3_CODE_ORCHESTRATION_INSTRUCTIONS;

function prependT3OrchestrationInstructions(prompt: string, instructions: string): string {
  return `<t3_code_orchestration_instructions>${instructions.trim()}</t3_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function t3OrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasT3Mcp) return input.prompt;
  const instructions = [
    !input.orchestrationDelivered
      ? orchestrationInstructions(input.hasDeviceTools)
      : input.hasDeviceTools && !input.deviceInstructionsDelivered
        ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
        : undefined,
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependT3OrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function t3OrchestrationSystemPrompt(
  hasT3Mcp: boolean,
  hasDeviceTools: boolean,
): string | undefined {
  return hasT3Mcp ? orchestrationInstructions(hasDeviceTools) : undefined;
}
