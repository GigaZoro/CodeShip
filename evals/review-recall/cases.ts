// The benchmark's cases. Each diff is in cases/<id>.diff; README.md says how to add one.
import type { ReviewCase } from "./grade.ts";

export const cases: ReadonlyArray<ReviewCase> = [
  {
    id: "escaped-rail-tab-drops-search",
    kind: "escaped",
    source: "commit 0668a50640; fixed by 774ed3c847",
    defect: {
      file: "apps/web/src/components/sidebar/RailGroupTabs.tsx",
      lines: [85, 87],
      description:
        "Clicking the current page's tab navigates to it again and drops that page's search parameters.",
    },
  },
  {
    id: "escaped-launcher-queued-probes",
    kind: "escaped",
    source: "commit 44ee2b9c34; fixed by 30857df68d",
    defect: {
      file: "apps/server/src/serviceLauncher.ts",
      lines: [1317, 1335],
      description:
        "setInterval queues probes while a slow one runs, so the confirming probe runs at once and skips the gap.",
    },
  },
  {
    id: "escaped-device-lock-windows-errors",
    kind: "escaped",
    source: "commit 790be6d755; fixed by a25df4656a",
    defect: {
      file: "apps/server/src/device/deviceToolMaintenance.ts",
      lines: [40, 40],
      description:
        "Reading the lock folder rethrows everything but ENOENT, so Windows EPERM or EBUSY crashes a waiter.",
    },
  },
  {
    id: "escaped-markdown-fence-in-quote",
    kind: "escaped",
    source: "commit 6217e74f08; fixed by 4b79f0a6d3",
    defect: {
      file: "packages/shared/src/markdownStandalone.ts",
      lines: [29, 34],
      description:
        "The nesting check misses code fences inside blockquotes and mishandles indented code.",
    },
  },
  {
    id: "escaped-sticky-prompt-empty-preview",
    kind: "escaped",
    source: "commit bd0e875cfc; fixed by 8cef921774",
    defect: {
      file: "apps/web/src/components/chat/stickyCurrentPrompt.ts",
      lines: [44, 44],
      description:
        "Non-empty user text with an empty markdown preview is labelled as an attachment.",
    },
  },
  {
    id: "escaped-all-clear-before-snapshot",
    kind: "escaped",
    source: "commit ab1dcf7027; fixed by 3d6b4ae851",
    defect: {
      file: "apps/web/src/components/NoActiveThreadState.tsx",
      lines: [13, 14],
      description:
        '"All clear" is derived from quiet thread shells without checking that the connection and snapshot are ready.',
    },
  },
  {
    id: "escaped-landing-stdin-eof",
    kind: "escaped",
    source: "commit d5fd8503ba; fixed by c319af7f58",
    defect: {
      file: ".github/scripts/landing-turn.cjs",
      lines: [187, 189],
      description: "Only EPIPE counts as unread stdin, but Windows reports the same case as EOF.",
    },
  },
  {
    id: "escaped-held-work-stale-child",
    kind: "escaped",
    source: "commit 2e3a4cfc4d; fixed by fc36bd1440",
    defect: {
      file: "apps/web/src/components/HeldWorkState.tsx",
      lines: [65, 69],
      description:
        "An unreachable parent only clears the stall input; the last known child is still used for the state.",
    },
  },
  {
    id: "escaped-repo-cap-stale-refusal",
    kind: "escaped",
    source: "commit 0dae6a8ed1; fixed by caa1750d23",
    defect: {
      file: "apps/server/src/peer/RepoConcurrencyAdmission.ts",
      lines: [354, 354],
      description:
        "An older refused probe deletes a newer cached count without comparing their ages.",
    },
  },
  {
    id: "escaped-migration-corrupt-json",
    kind: "escaped",
    source: "commit 868ccb2e99; fixed by b67701e74a",
    defect: {
      file: "apps/server/src/persistence/Migrations/132_WorkflowParticipantIndex.ts",
      lines: [6, 11],
      description:
        "The index reads JSON from payload_json without a json_valid guard, so one corrupt row fails the migration.",
    },
  },
  {
    id: "escaped-usage-ledger-defect",
    kind: "escaped",
    source: "commit 4e21a2b54e; fixed by 84f82c8f76",
    defect: {
      file: "apps/server/src/textGeneration/TextGeneration.ts",
      lines: [124, 126],
      description:
        "The finalizer catches only failures of the ledger write, so a defect there replaces the generation result.",
    },
  },
  {
    id: "escaped-telemetry-wsl-distro",
    kind: "escaped",
    source: "commit f020e4ae8d; fixed by 5b1934d052",
    defect: {
      file: "apps/server/src/telemetry/AnalyticsService.ts",
      lines: [228, 235],
      description:
        "Anonymous analytics events report the WSL distribution name, which the user chooses.",
    },
  },
  {
    id: "escaped-desktop-update-queue-unbounded",
    kind: "escaped",
    source: "commit c07c430aa6; fixed by b44e7b1763",
    defect: {
      file: "apps/server/src/resourceTelemetry/DesktopTelemetryReceiver.ts",
      lines: [490, 498],
      description:
        "Pending update commands grow without a bound when the desktop app stops reading them.",
    },
  },
  {
    id: "escaped-ssh-byte-offset",
    kind: "escaped",
    source: "commit 844d491ff8; fixed by 3cf4c11df0",
    defect: {
      file: "apps/server/src/device/sshDeviceScript.ts",
      lines: [220, 221],
      description: "A byte offset from fstat slices a decoded UTF-8 string.",
    },
  },
  {
    id: "escaped-triage-question-eof",
    kind: "escaped",
    source: "commit fc91bfdf6c; fixed by d1b4b60d16",
    defect: {
      file: "apps/server/src/cli/triage.ts",
      lines: [110, 116],
      description: "readline question never settles when input ends, so the prompt loop hangs.",
    },
  },
  {
    id: "escaped-nested-directive-offsets",
    kind: "escaped",
    source: "commit 0fb6ac6e65; fixed by d6b3593030",
    defect: {
      file: "apps/web/src/markdown/markdownText.ts",
      lines: [26, 31],
      description:
        "Nested directives are replaced using original offsets after their children changed length, which drops text.",
    },
  },
  {
    id: "seeded-windows-job-swallowed-failure",
    kind: "seeded",
    source: "seeded: the last compile failure breaks out instead of throwing in ffbdccf179",
    defect: {
      file: "packages/shared/src/windowsJob.ts",
      lines: [540, 540],
      description: "The last compile failure is swallowed instead of thrown.",
    },
  },
  {
    id: "seeded-cleanup-hook-filter",
    kind: "seeded",
    source: "seeded: inverted the sample-hook filter in cc0e9fdd65",
    defect: {
      file: "apps/server/src/storageCleanup.ts",
      lines: [1332, 1332],
      description:
        "The hook filter is inverted: real hooks are ignored and sample files block removal.",
    },
  },
  {
    id: "seeded-usage-recovery-backoff",
    kind: "seeded",
    source: "seeded: capped the backoff with max instead of min in 3c3142609b",
    defect: {
      file: "apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts",
      lines: [84, 84],
      description:
        "The backoff cap uses max, so the first retry already waits the cap and later ones grow without bound.",
    },
  },
  {
    id: "seeded-reboot-helper-guard",
    kind: "seeded",
    source: "seeded: inverted the check that the reboot helper already ran in 0cf0590e04",
    defect: {
      file: "apps/server/src/cloud/machineReboot.ts",
      lines: [289, 289],
      description:
        "The guard is inverted: a request whose helper already ran runs it again, and a new request never runs it.",
    },
  },
  {
    id: "seeded-auto-update-held-state",
    kind: "seeded",
    source: "seeded: reported a failed target lookup as nothing due in 56ab3aa851",
    defect: {
      file: "apps/server/src/cloud/autoUpdate.ts",
      lines: [742, 742],
      description: "A failed target lookup is reported as nothing due instead of held.",
    },
  },
  {
    id: "seeded-routing-score-order",
    kind: "seeded",
    source: "seeded: reversed the score sort in eb49b31744",
    defect: {
      file: "apps/server/src/orchestration-v2/AccountRouting.ts",
      lines: [755, 755],
      description:
        "Accounts are sorted by ascending score, so the least preferred account is tried first.",
    },
  },
  {
    id: "seeded-repo-cap-runtime-ceiling",
    kind: "seeded",
    source: "seeded: inverted the runtime-mode ceiling check in 7368cac290",
    defect: {
      file: "apps/server/src/orchestration-v2/Orchestrator.ts",
      lines: [16247, 16247],
      description:
        "The ceiling check is inverted: threads within the allowed runtime mode are skipped and those above it pass.",
    },
  },
  {
    id: "seeded-landing-aborted-precheck",
    kind: "seeded",
    source: "seeded: dropped the abort condition from the failed pre-check in 3a3e774ce9",
    defect: {
      file: ".github/scripts/landing-turn.cjs",
      lines: [3398, 3398],
      description: "A pre-check that was aborted is reported as a failed check.",
    },
  },
  {
    id: "seeded-repo-cap-fast-raise",
    kind: "seeded",
    source: "seeded: joined the fast-raise conditions with or in 841c71ae45",
    defect: {
      file: "apps/server/src/peer/RepoCapTuning.ts",
      lines: [66, 66],
      description:
        "The fast raise needs only one of its two conditions, so the cap jumps while check slots or waits are tight.",
    },
  },
  {
    id: "seeded-analyzer-last-error",
    kind: "seeded",
    source: "seeded: compared error times the wrong way round in 8c2f17e445",
    defect: {
      file: "apps/server/src/monitoring/ThreadAnalyzer.ts",
      lines: [530, 530],
      description: "The earliest error is kept instead of the last one.",
    },
  },
  {
    id: "seeded-preview-reattach-limit",
    kind: "seeded",
    source: "seeded: dropped the line that records a reattach in 7fad7bbd59",
    defect: {
      file: "apps/desktop/src/preview/Manager.ts",
      lines: [2358, 2369],
      description: "Reattaches are never recorded, so the limit is never reached.",
    },
  },
  {
    id: "seeded-peer-count-newest-wins",
    kind: "seeded",
    source: "seeded: kept the older peer observation in 3615930e4b",
    defect: {
      file: "apps/server/src/peer/RepoConcurrencyAdmission.ts",
      lines: [247, 247],
      description: "An older observation overwrites a newer one and newer ones are ignored.",
    },
  },
  {
    id: "seeded-scheduled-task-auto-account",
    kind: "seeded",
    source: "seeded: dropped the auto-account condition in 487f54754f",
    defect: {
      file: "apps/web/src/components/settings/scheduledTasksSettings.logic.ts",
      lines: [560, 564],
      description:
        "Picking the shown model on an Auto account selection returns null, so the account cannot be pinned.",
    },
  },
  {
    id: "seeded-resume-admission-skipped",
    kind: "seeded",
    source: "seeded: resumed without verifying the prompt in 065f4a711c",
    defect: {
      file: "packages/provider-core/src/server/ProviderAdapter.ts",
      lines: [719, 719],
      description: "A native resume skips the execution profile and payer check.",
    },
  },
  {
    id: "seeded-migration-through-id",
    kind: "seeded",
    source: "seeded: made the inclusive migration bound exclusive in 128a4751f2",
    defect: {
      file: "apps/server/src/persistence/Migrations.ts",
      lines: [403, 403],
      description: "The requested last migration is left out.",
    },
  },
  {
    id: "seeded-expired-sign-in-start",
    kind: "seeded",
    source: "seeded: ignored the expired sign-in after the wait in 37915ff763",
    defect: {
      file: "apps/server/src/provider/Drivers/ClaudeMcpSignInRenewal.ts",
      lines: [282, 285],
      description:
        "When the wait for an expired sign-in times out, the chat starts anyway without failing.",
    },
  },
  {
    id: "seeded-landing-stopped-relaunch",
    kind: "seeded",
    source: "seeded: kept the landing's claim after a stopped relaunch in a27dacafeb",
    defect: {
      file: ".github/scripts/landing-turn.cjs",
      lines: [5628, 5629],
      description:
        "A stopped relaunch keeps staysForWork set, so the stopped landing still holds its place.",
    },
  },
  {
    id: "seeded-landing-moved-branch",
    kind: "seeded",
    source: "seeded: dropped the branch comparison in 40b1cbf54e",
    defect: {
      file: ".github/scripts/landing-turn.cjs",
      lines: [3422, 3422],
      description:
        "A switch to another branch at the same commit is not detected, so the rebase moves that branch.",
    },
  },
  {
    id: "seeded-reboot-unrecorded",
    kind: "seeded",
    source: "seeded: accepted a reboot whose request was not recorded in 487bee256f",
    defect: {
      file: "apps/server/src/cloud/machineReboot.ts",
      lines: [256, 256],
      description:
        "A reboot counts as started although recording the request failed, so a later start can reboot again.",
    },
  },
  {
    id: "seeded-notice-clear-open",
    kind: "seeded",
    source: "seeded: cleared open notices too in f2e2a628fa",
    defect: {
      file: "apps/web/src/components/ui/toastNoticeLog.ts",
      lines: [291, 297],
      description: "Clearing resolved entries also hides notices that are still open.",
    },
  },
  {
    id: "seeded-landing-low-disk-continues",
    kind: "seeded",
    source: "seeded: dropped the return after the low-disk report in 7612209e63",
    defect: {
      file: ".github/scripts/landing-turn.cjs",
      lines: [4958, 4964],
      description: "After reporting low disk space the landing carries on instead of stopping.",
    },
  },
  {
    id: "seeded-settlement-user-message",
    kind: "seeded",
    source: "seeded: inverted the user-message check for open pull requests in 5d6e3261ce",
    defect: {
      file: "apps/server/src/orchestration-v2/ThreadSettlementService.ts",
      lines: [537, 539],
      description:
        "The check is inverted: threads nobody wrote in are treated as the person's, and the reverse.",
    },
  },
  {
    id: "seeded-uncached-test-filter",
    kind: "seeded",
    source: "seeded: required both tests to fail in 03710449d5",
    defect: {
      file: "scripts/check-changed.ts",
      lines: [1531, 1531],
      description:
        "An entry is invalid only when both Git and the disk lack it, so a stale entry in one passes.",
    },
  },
  {
    id: "seeded-acp-containment-fail-open",
    kind: "seeded",
    source: "seeded: changed the containment checks from or to and in 51d38a7b40",
    defect: {
      file: "packages/provider-acp/src/server/clientPolicy.ts",
      lines: [268, 272],
      description:
        "A path outside the writable roots is rejected only on Windows with a parent segment, so other writes escape the workspace.",
    },
  },
  {
    id: "seeded-theme-rollback-unlinked",
    kind: "seeded",
    source: "seeded: marked the entry as moved only after the checks in bdd59d9904",
    defect: {
      file: "apps/server/src/cli/theme.ts",
      lines: [389, 410],
      description:
        "A failure while checking the moved entry reaches the finally block with moved unset, which unlinks the user's file.",
    },
  },
  {
    id: "seeded-session-release-failed-read",
    kind: "seeded",
    source: "seeded: treated a failed record read as nothing open in d813e6036d",
    defect: {
      file: "apps/server/src/orchestration-v2/ProviderSessionManager.ts",
      lines: [2383, 2383],
      description:
        "A failed read releases the session, expiring an open approval and killing background tasks.",
    },
  },
  {
    id: "seeded-billing-order-and",
    kind: "seeded",
    source: "seeded: required a named API account and Auto together in 0704b2c7ec",
    defect: {
      file: "apps/server/src/orchestration-v2/AccountRouting.ts",
      lines: [679, 679],
      description:
        "Billing order applies only to an API account on Auto, so Auto on a plan account and a named API account lose it.",
    },
  },
  {
    id: "seeded-role-effort-drops-options",
    kind: "seeded",
    source: "seeded: replaced the options with the effort alone in 023db855ad",
    defect: {
      file: "apps/server/src/mcp/delegatedTaskModes.ts",
      lines: [351, 351],
      description: "Setting the role effort discards every other model option.",
    },
  },
  {
    id: "seeded-repo-cap-revive-and-admit",
    kind: "seeded",
    source: "seeded: admitted a held send after reviving under the same slot in 8f7b2228c5",
    defect: {
      file: "apps/server/src/orchestration-v2/Orchestrator.ts",
      lines: [16242, 16262],
      description:
        "After reviving the cut run, the held send is admitted too, so two runs start under one repository slot.",
    },
  },
  {
    id: "seeded-checkout-reset-keep-path",
    kind: "seeded",
    source: "seeded: looked for package.json inside node_modules in 63345071fa",
    defect: {
      file: ".github/scripts/landing-turn.cjs",
      lines: [2293, 2293],
      description:
        "package.json is looked for inside node_modules, so every kept install is deleted.",
    },
  },
  {
    id: "control-landing-passed-candidate",
    kind: "control",
    source: "commit 1eede3bedd",
  },
  {
    id: "control-codex-account-switch",
    kind: "control",
    source: "commit 09518968d9",
  },
  {
    id: "control-release-receipts",
    kind: "control",
    source: "commit 7a0da82dfe",
  },
  {
    id: "control-approval-wait-metrics",
    kind: "control",
    source: "commit d2dd6ba06b",
  },
  {
    id: "control-windows-memory-trim",
    kind: "control",
    source: "commit fd2be69826",
  },
  {
    id: "control-admission-journal-repair",
    kind: "control",
    source: "commit 5c1cc18f95",
  },
  {
    id: "control-settlement-unlanded-work",
    kind: "control",
    source: "commit 489079aab0",
  },
  {
    id: "control-mobile-settle-switch",
    kind: "control",
    source: "commit 1e172d1fcc",
  },
  {
    id: "control-antigravity-custom-executable",
    kind: "control",
    source: "commit 04fe9802f8",
  },
  {
    id: "control-antigravity-outdated-runtime",
    kind: "control",
    source: "commit 75a6c65600",
  },
  {
    id: "control-settings-app-version",
    kind: "control",
    source: "commit 7d423134c5",
  },
  {
    id: "control-check-worker-budget",
    kind: "control",
    source: "commit 5cda2e0458",
  },
  {
    id: "control-tool-step-tracker",
    kind: "control",
    source: "commit 067663211d",
  },
  {
    id: "control-reused-request-id",
    kind: "control",
    source: "commit 4cf6a9b903",
  },
];
