import type { SecretReference } from "@t3tools/contracts/secretReference";
import type {
  SecretSourceHistory,
  SecretSourceHistoryStore,
} from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface Row {
  readonly day: string;
  readonly reads: number;
  readonly failures: number;
  readonly retry_at: number;
  readonly hint: string | null;
}

// Losing the history only lets a restarted server read a little sooner, so neither query may stop
// a secret from being read.
const logged = (action: string, provider: SecretReference["provider"]) =>
  Effect.catchCause((cause) =>
    Effect.logWarning(`Could not ${action} how a secret source has been doing`, {
      provider,
      cause,
    }),
  );

/** One row per secret source that asks nobody, with no secret and no reference in it. */
export const make = Effect.map(SqlClient.SqlClient, (sql): SecretSourceHistoryStore => ({
  load: (provider) =>
    sql<Row>`SELECT day, reads, failures, retry_at, hint FROM secret_source_history
        WHERE provider = ${provider}`.pipe(
      Effect.map(([row]): SecretSourceHistory | undefined => {
        if (row === undefined) return undefined;
        const { retry_at: retryAt, ...rest } = row;
        return { ...rest, retryAt };
      }),
      logged("load", provider),
      Effect.map((history) => history ?? undefined),
    ),
  save: (provider, { retryAt, ...rest }) =>
    sql`INSERT INTO secret_source_history ${sql.insert({ provider, ...rest, retry_at: retryAt })}
        ON CONFLICT (provider) DO UPDATE SET day = excluded.day, reads = excluded.reads,
          failures = excluded.failures, retry_at = excluded.retry_at, hint = excluded.hint`.pipe(
      Effect.asVoid,
      logged("save", provider),
    ),
}));
