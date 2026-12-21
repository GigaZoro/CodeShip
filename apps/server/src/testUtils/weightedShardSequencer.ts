// @effect-diagnostics nodeBuiltinImport:off - Vitest loads the sequencer outside any Effect runtime.
import * as NodePath from "node:path";

import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

import { readServerDurations, shardFiles } from "../../../../scripts/lib/server-test-durations.ts";

export class WeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const root = NodePath.resolve(this.ctx.config.root, "../..");
    // A static JSON import would make every unsharded cached group depend on the weights.
    const table = readServerDurations(root);
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Vitest sharding runs before the Effect runtime.
    return shardFiles(files, index, count, table, process.platform, (spec) =>
      NodePath.relative(root, spec.moduleId),
    );
  }
}
