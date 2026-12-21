/**
 * Records a Kiro ACP replay transcript through the real orchestrator and
 * KiroAdapterV2, teeing only the protocol logger. Run from apps/server, signed in
 * with `kiro-cli login` and with `kiro-cli` on PATH (or T3_KIRO_BIN).
 *   node scripts/record-kiro-acp-replay-fixture.ts --scenario simple
 */
import {
  parseRecorderArguments,
  replayScenarioNames,
  validateReplayOutput,
} from "./replayRecorderArguments.ts";

if (import.meta.main) {
  const { values: flags } = parseRecorderArguments(
    {
      options: {
        force: { type: "boolean" },
        out: { type: "string" },
        scenario: { type: "string", multiple: true, default: [] },
      },
    },
    process.argv.slice(2),
  );
  const scenarios = replayScenarioNames(flags.scenario);
  validateReplayOutput(flags.out, scenarios.length);

  const { recordKiroReplay } = await import("./recordKiroReplay.ts");
  await recordKiroReplay(scenarios, flags);
}
