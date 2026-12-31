// @effect-diagnostics nodeBuiltinImport:off - reads its inputs as the tests the cache replays do.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  CANARY_CHANNELS,
  CANARY_DIRECTORY,
  CANARY_SUITE,
  canaryTitle,
} from "./compare-cached-passes.ts";

// `vp run cache:audit` edits these inputs and expects a rerun each time (runCacheCanary). Without them, as in every
// other run, there is nothing to read and the test passes.
const read = {
  direct: (file: string) => (NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : ""),
  child: (file: string) =>
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "-e",
        "const fs = require('node:fs'); const file = process.argv[1]; process.stdout.write(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')",
        file,
      ],
      { encoding: "utf8", maxBuffer: 1024 * 1024, windowsHide: true },
    ),
} satisfies Record<(typeof CANARY_CHANNELS)[number], (file: string) => string>;

describe(CANARY_SUITE, () => {
  it.each(CANARY_CHANNELS)(canaryTitle("%s"), (channel) => {
    const file = NodePath.join(import.meta.dirname, "../..", CANARY_DIRECTORY, `${channel}.txt`);
    // The comparison looks for what it wrote in this failure, which proves that the test read it.
    expect(read[channel](file)).not.toMatch(/^fail/);
  });
});
