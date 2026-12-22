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
NodeModule.syncBuiltinESMExports();
