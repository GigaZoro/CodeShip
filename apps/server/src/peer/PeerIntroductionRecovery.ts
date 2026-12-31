import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { LINK_CODE_TTL, revokeLinkCode } from "./PeerLinkBack.ts";
import * as PeerLinks from "./PeerLinks.ts";

interface Receipt {
  readonly run: string;
  readonly owner: AuthSessionId;
  readonly secret_name: string | null;
  readonly session_id: AuthSessionId | null;
  readonly pairing_id: string | null;
}

const storage = () =>
  new PeerLinkError({
    reason: "storage",
    message: "Could not save or recover the peer introduction.",
  });

// Only identifiers are durable. Write each before publishing the corresponding link or session.
export const makeRecovery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const links = yield* PeerLinks.PeerLinks;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const cutoff = Clock.currentTimeMillis.pipe(
    Effect.map((now) => now - Duration.toMillis(LINK_CODE_TTL)),
  );
  const prune = Effect.gen(function* () {
    yield* sql`DELETE FROM peer_introduction_receipts WHERE finished_at <= ${yield* cutoff}`;
  });

  const begin = Effect.fn("PeerIntroductionRecovery.begin")(function* (
    run: string,
    owner: AuthSessionId,
  ) {
    yield* prune;
    yield* sql`INSERT INTO peer_introduction_receipts (run, owner) VALUES (${run}, ${owner})`;
  }, Effect.mapError(storage));

  const remember = Effect.fn("PeerIntroductionRecovery.remember")(function* (
    run: string,
    change:
      | { secret_name: string }
      | { session_id: AuthSessionId }
      | { pairing_id: string }
      | { finished_at: number },
  ) {
    const rows = yield* sql`UPDATE peer_introduction_receipts SET ${sql.update(change)}
      WHERE run = ${run} AND finished_at IS NULL RETURNING run`;
    if (rows.length === 0) return yield* storage();
  }, Effect.mapError(storage));

  const rollback = Effect.fn("PeerIntroductionRecovery.rollback")(function* (
    run: string,
    owner: AuthSessionId,
  ) {
    // Mark cancellation durable first so a crash during cleanup retries the remaining steps.
    const [row] = yield* sql<Receipt>`UPDATE peer_introduction_receipts SET finished_at = NULL
      WHERE run = ${run} AND owner = ${owner} AND (finished_at IS NULL OR finished_at > ${yield* cutoff})
      RETURNING *`;
    if (!row) return false;
    const results = yield* Effect.all(
      [
        row.secret_name ? links.undoIntroduction(row.secret_name) : Effect.void,
        row.pairing_id ? revokeLinkCode(auth, row.pairing_id) : Effect.void,
        row.session_id ? auth.revokeSession(row.session_id) : Effect.void,
      ],
      { mode: "result" },
    );
    const failures = results.flatMap((result) =>
      result._tag === "Failure" ? [result.failure._tag] : [],
    );
    if (failures.length > 0) {
      yield* Effect.logWarning("Could not undo a peer introduction.", { reasons: failures });
      return yield* storage();
    }
    yield* sql`DELETE FROM peer_introduction_receipts WHERE run = ${run} AND owner = ${owner}`;
    return true;
  }, Effect.mapError(storage));

  const recover = Effect.gen(function* () {
    yield* prune;
    const rows =
      yield* sql<Receipt>`SELECT * FROM peer_introduction_receipts WHERE finished_at IS NULL`;
    yield* Effect.forEach(rows, (row) => rollback(row.run, row.owner), { discard: true });
  });
  yield* recover;
  yield* Effect.addFinalizer(() =>
    recover.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Peer introduction cleanup will retry at startup.", {
          reason: error._tag,
        }),
      ),
    ),
  );
  return { begin, remember, rollback };
});
