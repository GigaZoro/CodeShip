import { Atom } from "effect/reactivity";

import { environmentServerConfigsAtom, serverEnvironment } from "./server";

/** The database size and growth of every machine that reports them. */
export const databaseStatusesAtom = Atom.make((get) =>
  get(
    serverEnvironment.databaseStorageStatuses(
      JSON.stringify(
        [...get(environmentServerConfigsAtom)].flatMap(([environmentId, { environment }]) =>
          environment.capabilities.databaseStorage === true ? [environmentId] : [],
        ),
      ),
    ),
  ),
).pipe(Atom.withLabel("web-database-statuses"));
