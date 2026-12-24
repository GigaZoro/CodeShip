import * as NodeModule from "node:module";

import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import { TEST_MACHINE_SEATS } from "./machineSeats.ts";

// Agents inside a managed T3 service inherit its home and launcher context; CI has neither.
for (const name of ["T3CODE_HOME", "T3_BOOT_SERVICE_UNIT", SERVICE_LAUNCHER_CONTEXT_ENV]) {
  delete process.env[name];
}

// A test that replaces the config provider passes TEST_MACHINE_SEATS itself.
process.env.T3CODE_MACHINE_IMPLEMENTATION_SLOTS = TEST_MACHINE_SEATS;

// macOS reports file changes late or not at all on a busy machine. Watches here open but never
// report, so a test that waits for the OS fails on every machine instead of now and then.
const fs = process.getBuiltinModule("node:fs");
const openWatch = fs.watch;
fs.watch = ((...args: Parameters<typeof openWatch>) => {
  const watcher = openWatch(...args);
  const emit = watcher.emit.bind(watcher);
  watcher.emit = ((event: string, ...rest: ReadonlyArray<unknown>) =>
    event !== "change" && emit(event, ...rest)) as typeof watcher.emit;
  return watcher;
}) as typeof openWatch;

// Disk checks refuse work on a nearly full disk, so with the host's own free space a test passes or
// fails by machine. Every test gets 1 TiB free; one about a shortage provides its own reading.
const fsPromises = process.getBuiltinModule("node:fs/promises");
const readStats = fsPromises.statfs;
const FREE_BYTES = 1024n ** 4n;
fsPromises.statfs = (async (...args: Parameters<typeof readStats>) => {
  const stats = await readStats(...args);
  const free = FREE_BYTES / BigInt(stats.bsize);
  const count = (blocks: bigint) => (typeof stats.bsize === "bigint" ? blocks : Number(blocks));
  return Object.assign(stats, {
    blocks: count(2n * free),
    bfree: count(free),
    bavail: count(free),
  });
}) as typeof readStats;
NodeModule.syncBuiltinESMExports();
