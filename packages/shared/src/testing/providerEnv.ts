// Agent shells carry real provider credentials (CLIProxy sets ANTHROPIC_AUTH_TOKEN and
// ANTHROPIC_BASE_URL) and the agent's own T3 state. Tests that read the ambient environment
// then pass or fail by who runs them. Tests that need one of these variables set it
// themselves. Set T3CODE_TEST_KEEP_PROVIDER_ENV=1 to keep them, for example for a live run.
const PROVIDER_ENV_PREFIXES = ["ANTHROPIC_", "CLAUDE_", "CODEX_", "OPENAI_", "T3CODE_"];

const KEPT_ENV = new Set([
  // CI sets these so the transfer budget integration test writes its report for the job summary.
  "T3CODE_TRANSFER_BUDGET_REPORT_PATH",
  "T3CODE_TRANSFER_BUDGET_RESULT_PATH",
  "T3CODE_TRANSFER_BUDGET_SCENARIOS_PATH",
  // CI sets this so the upgrade test keeps its server logs and agent records when it fails.
  "T3CODE_UPGRADE_CHAOS_ARTIFACTS",
  // Opt-in: points the HtmlRender tests at a headless browser, which they skip without.
  "T3CODE_TEST_HEADLESS_SHELL",
]);

if (process.env.T3CODE_TEST_KEEP_PROVIDER_ENV !== "1") {
  for (const key of Object.keys(process.env)) {
    if (KEPT_ENV.has(key)) continue;
    if (PROVIDER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete process.env[key];
    }
  }
}

// check:changed runs tests with VITE_CACHE_PATH empty, and Vite+ aborts on an empty cache path,
// so a `vp` a test starts would fail. Unset, it uses its default cache, not the run's.
if (process.env.VITE_CACHE_PATH === "") delete process.env.VITE_CACHE_PATH;

// Where `node` is Vite+'s launcher, one started in a fixture's folder, which pins no version, looks
// the newest one up at nodejs.org about once an hour, and waits without a limit for the answer.
process.env.VP_NODE_VERSION = process.versions.node;
