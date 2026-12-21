const [database, since, ...other] = process.argv.slice(2);
const sinceMs = since === undefined ? 0 : Date.parse(since);
if (!database || database.startsWith("--") || other.length || !Number.isFinite(sinceMs)) {
  process.stderr.write(
    "Usage: node apps/server/scripts/auto-quota-report.ts <statev2.sqlite> [since-ISO]\n",
  );
  process.exitCode = 2;
} else {
  const NodeSqliteClient = await import("@t3tools/shared/nodeSqliteClient");
  const Effect = await import("effect/Effect");
  const { readQuotaShadowReport } = await import("../src/orchestration-v2/autoQuotaReport.ts");
  const report = await Effect.runPromise(
    readQuotaShadowReport(sinceMs).pipe(
      Effect.provide(
        NodeSqliteClient.layer({
          filename: database,
          readonly: true,
          readerWorker: false,
          writerWorker: false,
        }),
      ),
    ),
  );
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
