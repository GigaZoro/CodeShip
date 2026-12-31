// @effect-diagnostics nodeBuiltinImport:off - reads its inputs as the tests the cache replays do.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { CANARY_FOLDER_ENV } from "./cached-tests.ts";
import {
  CANARY_CHANNELS,
  CANARY_SUITE,
  canaryInput,
  canaryTitle,
} from "./compare-cached-passes.ts";

// `vp run cache:audit` edits these inputs and expects a rerun each time (runCacheCanary). Only it names their folder,
// so in every other run there is nothing to read and the test passes.
const folder = process.env[CANARY_FOLDER_ENV];
const read = {
  direct: (file: string) => NodeFS.readFileSync(file, "utf8"),
  child: (file: string) =>
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "-e",
        "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))",
        file,
      ],
      { encoding: "utf8", maxBuffer: 1024 * 1024, windowsHide: true },
    ),
} satisfies Record<(typeof CANARY_CHANNELS)[number], (file: string) => string>;

describe(CANARY_SUITE, () => {
  it.each(CANARY_CHANNELS)(canaryTitle("%s"), (channel) => {
    const content = folder === undefined ? "" : read[channel](canaryInput(folder, channel));
    // The comparison looks for what it wrote in this failure, which proves that the test read it.
    expect(content).not.toMatch(/^fail/);
  });
});
