// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { releaseFifoHolder } from "@t3tools/shared/processGroup";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The FIFO through which the holder of a command's group is reached. */
export const commandHolder = (directory: string) => NodePath.join(directory, "group-holder");

/**
 * Lets the holders of a chat's commands quit. The runner does it only once it recorded that the
 * chat got a command's end, which a test rarely waits for. Run it before the database closes.
 */
export const releaseCommandHolders = (threadId: ThreadId) =>
  SqlClient.SqlClient.pipe(
    Effect.flatMap(
      (sql) => sql<{ readonly directory: string }>`
        SELECT directory FROM command_runs WHERE thread_id = ${threadId}
      `,
    ),
    Effect.orDie,
    Effect.flatMap((rows) =>
      Effect.sync(() => {
        for (const { directory } of rows) releaseFifoHolder(commandHolder(directory));
      }),
    ),
  );
