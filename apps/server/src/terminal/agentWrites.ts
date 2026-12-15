import type { TerminalToolWriteInput } from "@t3tools/contracts/terminal";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const WRITE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export const claimAgentWrite = Effect.fn("terminal.claimAgentWrite")(function* (
  requestKey: string,
  threadId: string,
  input: TerminalToolWriteInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  // @effect-diagnostics-next-line globalJsonInEffect:off - delimit the input without hashing the caller's wait time.
  const identity = JSON.stringify([threadId, input.terminalId, input.input, input.enter !== false]);
  const fingerprint = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(identity));
  const now = yield* Clock.currentTimeMillis;
  yield* sql`DELETE FROM terminal_write_requests WHERE created_at < ${now - WRITE_RETENTION_MS}`;
  // Reserve before opening a shell. Only a failure known to precede the write can release the key.
  let attempted = false;
  const reserved = yield* Effect.acquireRelease(
    sql`INSERT INTO terminal_write_requests (request_key, fingerprint, created_at)
        VALUES (${requestKey}, ${fingerprint}, ${now})
        ON CONFLICT (request_key) DO NOTHING RETURNING request_key`,
    (rows) =>
      rows.length > 0 && !attempted
        ? sql`DELETE FROM terminal_write_requests WHERE request_key = ${requestKey}`.pipe(
            Effect.catch((cause) =>
              Effect.logError("Could not release terminal write request", { cause }),
            ),
          )
        : Effect.void,
  );
  if (reserved.length === 0) {
    const [prior] = yield* sql<{
      fingerprint: string;
      terminal_id: string | null;
      cursor: string | null;
    }>`SELECT fingerprint, terminal_id, cursor FROM terminal_write_requests WHERE request_key = ${requestKey}`;
    if (prior && prior.fingerprint !== fingerprint) return { kind: "conflict" } as const;
    if (prior?.terminal_id == null || prior.cursor === null) return { kind: "pending" } as const;
    return { kind: "replay", terminalId: prior.terminal_id, cursor: prior.cursor } as const;
  }
  return {
    kind: "new",
    write: <E>(terminalId: string, cursor: string, send: Effect.Effect<void, E>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          attempted = true;
          yield* restore(send);
          yield* sql`UPDATE terminal_write_requests SET terminal_id = ${terminalId}, cursor = ${cursor}
              WHERE request_key = ${requestKey}`;
        }),
      ),
  } as const;
});
