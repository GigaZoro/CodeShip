import { EnvironmentId, type DatabaseStorageStatus } from "@t3tools/contracts";

const gib = 1024 ** 3;

/** A machine's 36 GB database that grows 5 GB a day, with a warning while it could fill the disk. */
export function growingDatabase(
  environmentId: string,
  growthWarning?: DatabaseStorageStatus["growthWarning"],
) {
  const status: DatabaseStorageStatus = {
    databaseBytes: 36 * gib,
    reclaimableBytes: 0,
    fragmentedBytes: 0,
    incrementalVacuumEnabled: true,
    compactCommand: "t3 doctor",
    dailyGrowthBytes: 5 * gib,
    ...(growthWarning === undefined ? {} : { growthWarning }),
  };
  return { environmentId: EnvironmentId.make(environmentId), status };
}

export const GROWING_DATABASE_WARNING =
  "Database 36.0 GB · Grows 5.00 GB a day · Disk could be full in about 4 days";
