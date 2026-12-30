// Node must choose the runtime before it parses the TypeScript entry.
const problem = require("./pinned-node.cjs").usePinnedNode();
if (problem !== null) {
  process.stderr.write(`check:changed: ${problem}\n`);
  process.exit(1);
}
