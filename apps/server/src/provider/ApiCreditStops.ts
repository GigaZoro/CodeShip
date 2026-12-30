import { ServerProviderApiCredit } from "@t3tools/contracts/provider";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import type { AccountSpend } from "../usage/UsageService.ts";

const fields = ServerProviderApiCredit.fields;
const CreditStopReport = Schema.Struct({
  version: Schema.Literal(1),
  accounts: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      cycleStart: fields.cycleStart,
      cycleEnd: fields.cycleEnd,
      grantUsd: fields.grantUsd,
      exhaustedAt: Schema.String,
      stopKind: fields.stopKind,
      spendUsd: fields.spendUsd,
      unpricedUsage: fields.unpricedUsage,
      sharedSpend: Schema.optionalKey(Schema.Literal(true)),
      noApiLaunches: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
});
export type CreditStopReport = typeof CreditStopReport.Type;
const encode = Schema.encodeEffect(Schema.fromJsonString(CreditStopReport));

/** Local Machine Health can reconcile an existing hold without running the meter or reading chats.
 * Include only fields a reader can compare with the durable stop or use to explain the anomaly. */
export function creditStopReport(
  balances: ReadonlyMap<ProviderInstanceId, ServerProviderApiCredit>,
  history: ReadonlyMap<ProviderInstanceId, AccountSpend>,
): CreditStopReport {
  const accounts = [];
  for (const [instanceId, balance] of balances) {
    if (balance.balanceState !== "exhausted" || !balance.exhaustedAt) continue;
    const spent = history.get(instanceId);
    const { cycleStart, cycleEnd, grantUsd, exhaustedAt, stopKind, spendUsd, unpricedUsage } =
      balance;
    accounts.push({
      instanceId,
      cycleStart,
      cycleEnd,
      grantUsd,
      exhaustedAt,
      ...(stopKind ? { stopKind } : {}),
      spendUsd,
      unpricedUsage,
      ...(spent?.sharedSpend ? { sharedSpend: true as const } : {}),
      ...(spent?.noApiLaunches && Date.parse(balance.meteringStartedAt) <= Date.parse(cycleStart)
        ? { noApiLaunches: true as const }
        : {}),
    });
  }
  return { version: 1 as const, accounts };
}

// Admission never waits on disk. Keep the latest full state while the previous write finishes.
// A failed write is retried on the next reading, even when the same stop is still in force.
export const makeCreditStopPublisher = Effect.fn("ApiCreditStops.make")(function* <E, R>(
  save: (contents: string) => Effect.Effect<void, E, R>,
) {
  const pending = yield* Queue.sliding<CreditStopReport>(1);
  let written: string | undefined;
  yield* Effect.gen(function* () {
    const contents = (yield* encode(yield* Queue.take(pending))) + "\n";
    if (contents === written) return;
    yield* save(contents);
    written = contents;
  }).pipe(
    Effect.catch(() => Effect.logWarning("Could not publish API credit stops for Machine Health")),
    Effect.forever,
    Effect.forkScoped,
  );
  return (report: CreditStopReport) => Queue.offer(pending, report).pipe(Effect.asVoid);
});

export const creditStopPublisher = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, "providers", "claudeAgent", "credit-stops.json");
  return yield* makeCreditStopPublisher((contents) =>
    writeFileStringAtomically({ replaces: "any", filePath, contents, mode: 0o600 }),
  );
});
