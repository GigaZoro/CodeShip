import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import { readQuotaShadowReport } from "../src/orchestration-v2/autoQuotaReport.ts";

const [database, since, ...other] = process.argv.slice(2);
const sinceMs = since === undefined ? 0 : Date.parse(since);
if (!database || other.length || !Number.isFinite(sinceMs)) {
  process.stderr.write(
    "Usage: node apps/server/scripts/auto-quota-report.ts <statev2.sqlite> [since-ISO]\n",
  );
  process.exitCode = 2;
} else {
  const report = await Effect.runPromise(
    readQuotaShadowReport(sinceMs).pipe(
      Effect.provide(
        NodeSqliteClient.layer({
          filename: database,
          readonly: true,
          readerWorker: false,
          checkpointWorker: false,
        }),
      ),
    ),
  );
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
